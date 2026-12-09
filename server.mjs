import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const dataDir = path.join(here, 'data');
const projectsDir = path.join(dataDir, 'projects');
const dbPath = path.join(dataDir, 'projects.json');
const host = '127.0.0.1';
const port = Number(process.env.WAVE_MASTER_PORT || 4173);
const MAX_BODY = 4 * 1024 * 1024;

const providerDefaults = {
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', kind: 'openai-compatible', needsKey: true },
  gemini: { label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', kind: 'openai-compatible', needsKey: true },
  kimi: { label: 'Kimi', baseUrl: 'https://api.moonshot.ai/v1', kind: 'openai-compatible', needsKey: true },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', kind: 'openai-compatible', needsKey: true },
  ollama: { label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', kind: 'openai-compatible', needsKey: false },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', kind: 'openai-compatible', needsKey: false },
  compatible: { label: 'OpenAI-compatible endpoint', baseUrl: '', kind: 'openai-compatible', needsKey: true },
};

const credentials = new Map(); // Deliberately memory-only: secrets are never written to disk.
const agentModels = new Map();
const debugPatches = new Map();
let projects = [];
let dockerReady = false;

await fs.mkdir(projectsDir, { recursive: true });
async function loadLocalEnv() {
  let source;
  try { source = await fs.readFile(path.join(here, '.env'), 'utf8'); } catch { return; }
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const splitAt = line.indexOf('=');
    if (splitAt < 1) continue;
    const name = line.slice(0, splitAt).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || process.env[name] !== undefined) continue;
    let value = line.slice(splitAt + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[name] = value;
  }
}
await loadLocalEnv();
for (const [id, envName, baseEnv] of [
  ['openai','OPENAI_API_KEY','OPENAI_BASE_URL'], ['gemini','GEMINI_API_KEY','GEMINI_BASE_URL'],
  ['kimi','KIMI_API_KEY','KIMI_BASE_URL'], ['openrouter','OPENROUTER_API_KEY','OPENROUTER_BASE_URL'],
  ['compatible','COMPATIBLE_API_KEY','COMPATIBLE_BASE_URL'],
]) {
  const apiKey = process.env[envName];
  if (!apiKey) continue;
  const meta = providerDefaults[id];
  credentials.set(id, { ...meta, apiKey, baseUrl: process.env[baseEnv] || meta.baseUrl, source: 'env', verified: false });
}
for (const [id, envName] of [['ollama','OLLAMA_BASE_URL'], ['lmstudio','LMSTUDIO_BASE_URL']]) {
  const baseUrl = process.env[envName];
  if (baseUrl) credentials.set(id, { ...providerDefaults[id], baseUrl, apiKey: '', source: 'env', verified: false });
}
try { projects = JSON.parse(await fs.readFile(dbPath, 'utf8')); } catch { projects = []; }
try { dockerReady = spawnSync('docker', ['image', 'inspect', 'node:22-alpine'], { encoding: 'utf8', timeout: 5000 }).status === 0; } catch { dockerReady = false; }

function send(res, status, value, headers = {}) {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  res.writeHead(status, { 'content-type': typeof value === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(body);
}
function safeError(error) { return String(error?.message || error || 'Unknown error').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 900); }
function localHost(hostname) { return ['127.0.0.1', 'localhost', '::1'].includes(hostname); }
function allowedOrigin(req) {
  const origin = req.headers.origin;
  return !origin || origin === `http://${host}:${port}` || origin === `http://localhost:${port}`;
}
async function readBody(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > MAX_BODY) throw new Error('Request is too large.');
  }
  try { return JSON.parse(data || '{}'); } catch { throw new Error('Request must be valid JSON.'); }
}
async function persistProjects() { await fs.writeFile(dbPath, JSON.stringify(projects, null, 2), { mode: 0o600 }); }
function projectDir(id) { return path.join(projectsDir, id); }
function findProject(id) { return projects.find(p => p.id === id); }
function relativeFile(projectPath, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative)) throw new Error('Invalid project file path.');
  const resolved = path.resolve(projectPath, relative);
  if (resolved !== projectPath && !resolved.startsWith(projectPath + path.sep)) throw new Error('File path escapes this project.');
  return resolved;
}
function parseJsonReply(text) {
  const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); } catch {
    const match = clean.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error('The selected model returned an unreadable response. Try again or choose another model.');
  }
}
function getProvider(providerId) {
  const record = credentials.get(providerId);
  if (!record) throw new Error(`Connect ${providerDefaults[providerId]?.label || 'a model provider'} in Settings first.`);
  return record;
}
async function providerFetch(record, route, options = {}) {
  const base = record.baseUrl.replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', ...options.headers };
  if (record.apiKey) headers.authorization = `Bearer ${record.apiKey}`;
  const response = await fetch(base + route, { ...options, headers, signal: AbortSignal.timeout(120000) });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
    throw new Error(`${record.label} returned ${response.status}: ${detail || response.statusText}`);
  }
  return response;
}
async function listModels(providerId) {
  const record = getProvider(providerId);
  const response = await providerFetch(record, '/models', { method: 'GET', headers: { accept: 'application/json' } });
  const json = await response.json();
  const models = (json.data || json.models || []).map(item => typeof item === 'string' ? item : item.id || item.name).filter(Boolean);
  return models;
}
async function chat(providerId, model, messages, options = {}) {
  const record = getProvider(providerId);
  if (!model) throw new Error('Choose a model first.');
  const response = await providerFetch(record, '/chat/completions', { method: 'POST', body: JSON.stringify({ model, messages, temperature: options.temperature ?? 0.2, max_tokens: options.maxTokens ?? 6000 }) });
  const json = await response.json();
  const content = json.choices?.[0]?.message?.content;
  if (Array.isArray(content)) return content.map(part => part.text || '').join('');
  if (typeof content !== 'string') throw new Error('The provider response did not contain assistant text.');
  return content;
}
function agentModel(agent, fallback) { return agentModels.get(agent) || fallback; }
async function callAgent(agent, userText, providerId, model, extra = '') {
  const prompts = {
    Planner: 'You are Wave Master Planner. Turn the user request into a concrete short plan with app name, purpose, framework, pages, and ordered tasks. Return JSON only: {"title":"...","summary":"...","framework":"...","tasks":[{"title":"...","description":"..."}]}. Do not claim work has run.',
    Builder: 'You are Wave Master Builder. Create a complete small web project. Return JSON only: {"summary":"...","files":{"index.html":"...","style.css":"...","app.js":"..."},"commands":["..."]}. Include index.html and every required file. Use relative paths, no dependencies unless truly needed, and no secret values. Make it accessible and responsive. Do not claim tests or commands ran.',
    Edit: 'You are Wave Master Coding Agent. Update the supplied project files to satisfy the user change request. Return JSON only: {"summary":"...","files":{"relative/path":"complete updated contents"},"commands":["..."]}. Include every changed file in full. Preserve working features, use safe relative paths, and do not claim tests or commands ran.',
    Test: 'You are Wave Master Testing Agent. Review the provided project files and propose runnable test commands and concrete checks. Return JSON only with {"checks":[...],"commands":[...],"risk":"..."}. You must not claim tests ran; execution is handled separately.',
    Debug: 'You are Wave Master Debugging Agent. Analyze the actual error and the project files. Return JSON only with {"cause":"...","patches":[{"path":"...","content":"..."}],"explanation":"..."}. Do not claim the fix is validated.',
  };
  const chosen = agentModel(agent, { providerId, model });
  return chat(chosen.providerId, chosen.model, [
    { role: 'system', content: prompts[agent] || prompts.Builder },
    { role: 'user', content: `${userText}\n\nProject context:\n${extra}` },
  ], { temperature: agent === 'Builder' || agent === 'Edit' ? 0.15 : 0.25 });
}
function makeProject(title, prompt, ownerModel) {
  return { id: randomUUID(), title: String(title || 'New project').slice(0, 80), prompt: String(prompt || '').slice(0, 12000), providerId: ownerModel.providerId, model: ownerModel.model, status: 'Planning', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), events: [], checkpoints: [] };
}
function event(project, agent, status, message, details = '') {
  const e = { id: randomUUID(), at: new Date().toISOString(), agent, status, message, details };
  project.events.unshift(e);
  project.events = project.events.slice(0, 100);
  return e;
}
async function writeFiles(project, files) {
  const root = projectDir(project.id);
  await fs.mkdir(root, { recursive: true });
  const changed = [];
  for (const [name, content] of Object.entries(files)) {
    if (typeof content !== 'string' || content.length > 1024 * 1024) throw new Error('Generated file is invalid or too large.');
    const target = relativeFile(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    let before = '';
    try { before = await fs.readFile(target, 'utf8'); } catch {}
    await fs.writeFile(target, content, 'utf8');
    changed.push({ path: name, changeType: before ? 'modified' : 'added', before, after: content });
  }
  return changed;
}
async function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}
async function readProjectFiles(id) {
  const root = projectDir(id), result = {};
  for (const name of await listFiles(root)) {
    if (name.length > 300) continue;
    try { const content = await fs.readFile(relativeFile(root, name), 'utf8'); if (content.length <= 180000) result[name] = content; } catch {}
  }
  return result;
}
function parseGeneratedFiles(text) {
  const result = parseJsonReply(text);
  if (!result || typeof result.files !== 'object' || Array.isArray(result.files)) throw new Error('The model response did not include a project files object. No files were changed.');
  const entries = Object.entries(result.files);
  if (!entries.length || entries.length > 40 || !entries.some(([name]) => name === 'index.html')) throw new Error('The model must return index.html and no more than 40 project files. No files were changed.');
  for (const [name, content] of entries) {
    if (typeof content !== 'string' || content.length > 1024 * 1024) throw new Error('A generated project file is invalid or too large. No files were changed.');
    relativeFile(path.resolve('project-root'), name);
  }
  return result;
}
function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ -1) >>> 0;
}
async function zipProject(id) {
  const root = projectDir(id); const files = await listFiles(root); const local = []; const central = []; let offset = 0;
  for (const name of files) {
    const data = await fs.readFile(relativeFile(root, name)); const nameBuf = Buffer.from(name.replace(/\\/g, '/')); const crc = crc32(data); const compressed = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50,0); lh.writeUInt16LE(20,4); lh.writeUInt16LE(0,6); lh.writeUInt16LE(8,8); lh.writeUInt32LE(crc,14); lh.writeUInt32LE(compressed.length,18); lh.writeUInt32LE(data.length,22); lh.writeUInt16LE(nameBuf.length,26); lh.writeUInt16LE(0,28);
    local.push(lh,nameBuf,compressed);
    const ch=Buffer.alloc(46); ch.writeUInt32LE(0x02014b50,0); ch.writeUInt16LE(20,4); ch.writeUInt16LE(20,6); ch.writeUInt16LE(0,8); ch.writeUInt16LE(8,10); ch.writeUInt32LE(crc,16); ch.writeUInt32LE(compressed.length,20); ch.writeUInt32LE(data.length,24); ch.writeUInt16LE(nameBuf.length,28); ch.writeUInt32LE(offset,42); central.push(ch,nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(central); const end=Buffer.alloc(22); end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(files.length,8); end.writeUInt16LE(files.length,10); end.writeUInt32LE(cd.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,cd,end]);
}
async function handleApi(req, res, url) {
  if (!allowedOrigin(req)) return send(res, 403, { error: 'Cross-origin requests are not allowed.' });
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, { app: 'Wave Master', providers: [...credentials].map(([id, c]) => ({ id, label: c.label, baseUrl: c.baseUrl, connected: c.verified === true, configured: true, source: c.source || 'session' })), agents: ['Planner','Builder','Test','Debug'], runtime: { docker: dockerReady, isolatedExecution: dockerReady, reason: dockerReady ? '' : 'Docker and its local node:22-alpine runner image are required. No command will run until both are available.' } });
  if (req.method === 'POST' && url.pathname === '/api/providers/connect') {
    const body = await readBody(req); const meta = providerDefaults[body.provider]; if (!meta) return send(res, 400, { error: 'Choose a supported provider.' });
    const baseUrl = String(body.baseUrl || meta.baseUrl).replace(/\/+$/, ''); let parsed;
    try { parsed = new URL(baseUrl); } catch { return send(res, 400, { error: 'Enter a valid provider URL.' }); }
    if (!['http:', 'https:'].includes(parsed.protocol) || (parsed.protocol === 'http:' && !localHost(parsed.hostname))) return send(res, 400, { error: 'Use HTTPS for cloud providers. HTTP is allowed only for a local model server.' });
    if (meta.needsKey && !body.apiKey && !credentials.get(body.provider)?.apiKey) return send(res, 400, { error: 'Enter the provider API key. It will be held in memory for this session only.' });
    const record = { ...meta, baseUrl, apiKey: String(body.apiKey || credentials.get(body.provider)?.apiKey || ''), label: meta.label, source: body.apiKey ? 'session' : (credentials.get(body.provider)?.source || 'session'), verified: false };
    credentials.set(body.provider, record);
    try { const models = await listModels(body.provider); record.verified = true; return send(res, 200, { connected: true, models }); }
    catch (error) { credentials.delete(body.provider); return send(res, 502, { error: safeError(error) }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/disconnect') { const body=await readBody(req); credentials.delete(body.provider); return send(res,200,{disconnected:true}); }
  if (req.method === 'POST' && url.pathname === '/api/agents/model') { const body=await readBody(req); if(!['Planner','Builder','Test','Debug','Edit'].includes(body.agent))return send(res,400,{error:'Unknown agent.'}); if(!providerDefaults[body.providerId]||!body.model)return send(res,400,{error:'Choose a connected provider and model.'}); getProvider(body.providerId); agentModels.set(body.agent,{providerId:body.providerId,model:String(body.model)}); return send(res,200,{saved:true}); }
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'providers' && parts[2] && parts[3] === 'models') { try{return send(res,200,{models:await listModels(parts[2])})}catch(e){return send(res,502,{error:safeError(e)})} }
  if (req.method === 'GET' && url.pathname === '/api/projects') return send(res,200,{projects});
  if (req.method === 'POST' && url.pathname === '/api/projects') {
    const body=await readBody(req); if(!String(body.prompt||'').trim())return send(res,400,{error:'Describe the app you want to build.'});
    try { getProvider(body.providerId); const p=makeProject('',body.prompt,{providerId:body.providerId,model:body.model}); event(p,'Planner','working','Sending the request to the selected model.'); const raw=await callAgent('Planner',body.prompt,body.providerId,body.model); const plan=parseJsonReply(raw); p.title=String(plan.title||'New project').slice(0,80); p.summary=String(plan.summary||''); p.framework=String(plan.framework||''); p.tasks=Array.isArray(plan.tasks)?plan.tasks.slice(0,20):[]; p.status='Plan ready'; event(p,'Planner','completed','The model returned a project plan.'); projects.unshift(p); await persistProjects(); await fs.mkdir(projectDir(p.id),{recursive:true}); return send(res,201,{project:p}); }
    catch(e){return send(res,502,{error:safeError(e)})}
  }
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'projects' && parts[2]) {
    const p=findProject(parts[2]); if(!p)return send(res,404,{error:'Project not found.'});
    if(parts[3]==='export') { const zip=await zipProject(p.id); res.writeHead(200,{'content-type':'application/zip','content-disposition':`attachment; filename="${p.id}.zip"`,'cache-control':'no-store'});return res.end(zip); }
    if(parts[3]==='files') return send(res,200,{files:await listFiles(projectDir(p.id))});
    if(parts[3]==='events') return send(res,200,{events:p.events||[]});
    if(parts[3]==='preview') { let html=''; try{html=await fs.readFile(relativeFile(projectDir(p.id),'index.html'),'utf8')}catch{}; if(!html)return send(res,404,'No index.html exists yet. Ask the Builder agent to generate the app.'); if(!/<base\b/i.test(html))html=html.replace(/<head([^>]*)>/i,`<head$1><base href="/preview/${p.id}/">`); return send(res,200,html,{'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'self' data: blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'none'; frame-ancestors 'self'"}); }
    if(parts[3]==='file' && url.searchParams.has('path')) { const target=relativeFile(projectDir(p.id),url.searchParams.get('path')); return send(res,200,await fs.readFile(target,'utf8')); }
    return send(res,200,{project:p});
  }
  if (req.method === 'PUT' && parts[0] === 'api' && parts[1] === 'projects' && parts[2] && parts[3] === 'file') {
    const p=findProject(parts[2]); if(!p)return send(res,404,{error:'Project not found.'}); const body=await readBody(req);
    if(typeof body.content!=='string'||body.content.length>1024*1024)return send(res,400,{error:'File content is invalid or too large.'});
    try { const root=projectDir(p.id); const target=relativeFile(root,body.path); let before=''; try{before=await fs.readFile(target,'utf8')}catch{}; p.checkpoints=p.checkpoints||[]; p.checkpoints.unshift({id:randomUUID(),at:new Date().toISOString(),path:body.path,content:before}); p.checkpoints=p.checkpoints.slice(0,20); await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,body.content,'utf8'); p.updatedAt=new Date().toISOString(); event(p,'Editor','completed',`Saved ${body.path}.`); await persistProjects(); return send(res,200,{saved:true,path:body.path}); }
    catch(e){return send(res,400,{error:safeError(e)})}
  }
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'projects' && parts[2]) {
    const p=findProject(parts[2]); if(!p)return send(res,404,{error:'Project not found.'}); const body=await readBody(req);
    if(parts[3]==='build' || parts[3]==='chat') {
      const agent=parts[3]==='build'?'Builder':'Edit'; const prompt=String(body.prompt||p.prompt); const providerId=body.providerId||p.providerId; const model=body.model||p.model;
      try { getProvider(providerId); const existing=await readProjectFiles(p.id); event(p,agent,'working',parts[3]==='build'?'Generating project files with the selected model.':'Sending the requested edit to the selected model.'); await persistProjects(); const raw=await callAgent(agent,prompt,providerId,model,Object.keys(existing).length?JSON.stringify(existing):''); const generated=parseGeneratedFiles(raw); const changes=await writeFiles(p,generated.files); p.status='Files generated'; p.updatedAt=new Date().toISOString(); p.lastChanges=changes.map(c=>({path:c.path,changeType:c.changeType})); p.lastSummary=String(generated.summary||''); p.commands=Array.isArray(generated.commands)?generated.commands.slice(0,20):[]; event(p,agent,'completed','The model generated project files.',p.lastChanges.map(c=>c.path).join(', ')); await persistProjects(); return send(res,200,{project:p,changes:p.lastChanges,summary:p.lastSummary,commands:p.commands,preview:`/api/projects/${p.id}/preview`}); }
      catch(e){event(p,agent,'failed',safeError(e));await persistProjects();return send(res,502,{error:safeError(e),events:p.events})}
    }
    if(parts[3]==='test') {
      try { const plan=await callAgent('Test',`Create a test plan for project ${p.title}. User asked: ${body.prompt||'test the app'}`,body.providerId||p.providerId,body.model||p.model,JSON.stringify(await readProjectFiles(p.id))); const parsed=parseJsonReply(plan); event(p,'Test','waiting',dockerReady?'Test plan ready; approve a Docker run to execute it.':'Test plan ready; execution is blocked because Docker is unavailable.',JSON.stringify(parsed)); await persistProjects(); return send(res,200,{testPlan:parsed,executed:false,runtimeAvailable:dockerReady,message:dockerReady?'Commands require explicit approval before execution.':'Install Docker Desktop to execute project tests in an isolated container.'}); }
      catch(e){event(p,'Test','failed',safeError(e));await persistProjects();return send(res,502,{error:safeError(e)})}
    }
    if(parts[3]==='debug') {
      try {
        const source=JSON.stringify(await readProjectFiles(p.id));
        event(p,'Debug','working','Sending the actual project and error details to the selected model.'); await persistProjects();
        const raw=await callAgent('Debug',String(body.error||'Review the project for a visible defect.'),body.providerId||p.providerId,body.model||p.model,source);
        const result=parseJsonReply(raw); const candidate=Array.isArray(result.patches)?result.patches.find(x=>typeof x.path==='string'&&typeof x.content==='string'):null;
        if(!candidate)throw new Error('The model did not return a project file patch. No file was changed.');
        relativeFile(projectDir(p.id),candidate.path);
        const patchId=randomUUID(); debugPatches.set(patchId,{projectId:p.id,path:candidate.path,content:candidate.content,explanation:String(result.explanation||result.cause||'')});
        event(p,'Debug','waiting','A proposed patch is ready for review. It has not been applied.',String(result.explanation||result.cause||'')); await persistProjects();
        return send(res,200,{patchId,cause:String(result.cause||''),explanation:String(result.explanation||''),path:candidate.path,applied:false});
      } catch(e) { event(p,'Debug','failed',safeError(e)); await persistProjects(); return send(res,502,{error:safeError(e)}); }
    }
    if(parts[3]==='apply-debug') {
      if(body.approved!==true)return send(res,403,{error:'Review and approve the patch first. No file was changed.'});
      const patch=debugPatches.get(body.patchId); if(!patch||patch.projectId!==p.id)return send(res,404,{error:'Patch expired or does not belong to this project.'});
      try { const changes=await writeFiles(p,{[patch.path]:patch.content}); debugPatches.delete(body.patchId); event(p,'Debug','completed','The reviewed patch was applied. Tests have not been run.',changes.map(c=>c.path).join(', ')); await persistProjects(); return send(res,200,{applied:true,changes:[{path:patch.path,changeType:changes[0]?.changeType||'modified'}]}); }
      catch(e){return send(res,400,{error:safeError(e)})}
    }
    if(parts[3]==='run') {
      if(!dockerReady)return send(res,503,{error:'Docker is required for isolated command execution. No command was run.'});
      if(body.approved!==true)return send(res,403,{error:'Explicit approval is required. No command was run.'});
      const allowed=new Set(['npm test','npm run test','npm run build','npm run lint']); if(!allowed.has(body.command))return send(res,400,{error:'This command is not in the safe command list.'});
      const startedAt=new Date().toISOString(); const out=await runDocker(projectDir(p.id),body.command); const endedAt=new Date().toISOString(); event(p,'Terminal',out.code===0?'completed':'failed',`${body.command} · exit code ${out.code} · approved`,JSON.stringify({command:body.command,requestingAgent:'Testing Agent',approved:true,startedAt,endedAt,output:out.output,exitCode:out.code})); await persistProjects(); return send(res,200,{...out,executed:true,command:body.command,approved:true,startedAt,endedAt});
    }
    if(parts[3]==='export') { const zip=await zipProject(p.id); res.writeHead(200,{'content-type':'application/zip','content-disposition':`attachment; filename="${p.id}.zip"`,'cache-control':'no-store'});return res.end(zip); }
    return send(res,404,{error:'Unknown project action.'});
  }
  if (req.method === 'GET' && url.pathname === '/api/agents') return send(res,200,{agents:[{id:'Planner',label:'Planner Agent'},{id:'Builder',label:'Coding Agent'},{id:'Test',label:'Testing Agent'},{id:'Debug',label:'Debugging Agent'}],models:Object.fromEntries(agentModels)});
  return send(res,404,{error:'API route not found.'});
}
function runDocker(projectPath, command) {
  return new Promise(resolve=>{
    const args=['run','--rm','--pull=never','--network=none','--memory=1g','--cpus=2','--tmpfs','/workspace:rw,size=512m','-v',`${projectPath}:/input:ro`,'-w','/workspace','node:22-alpine','sh','-lc',`cp -a /input/. /workspace/ && ${command}`];
    const child=spawn('docker',args,{windowsHide:true});let output='';const timer=setTimeout(()=>child.kill(),120000);
    child.stdout.on('data',d=>{output+=d.toString();if(output.length>12000)output=output.slice(-12000)});child.stderr.on('data',d=>{output+=d.toString();if(output.length>12000)output=output.slice(-12000)});
    child.on('error',e=>{clearTimeout(timer);resolve({code:127,output:safeError(e),executed:false})});child.on('close',code=>{clearTimeout(timer);resolve({code:code??1,output,executed:true})});
  });
}
const server=http.createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,`http://${host}:${port}`);
    if(url.pathname.startsWith('/api/'))return await handleApi(req,res,url);
    if(url.pathname.startsWith('/preview/')) { const parts=url.pathname.split('/').filter(Boolean),id=parts[1],p=findProject(id); if(!p)return send(res,404,'Project not found.'); if(parts.length===2||parts.length===2&&url.pathname.endsWith('/')){url.pathname=`/api/projects/${id}/preview`;return await handleApi({ ...req, method:'GET', headers:req.headers },res,url)}; const relative=parts.slice(2).map(decodeURIComponent).join('/'); const target=relativeFile(projectDir(id),relative); const mime={html:'text/html; charset=utf-8',css:'text/css; charset=utf-8',js:'text/javascript; charset=utf-8',mjs:'text/javascript; charset=utf-8',json:'application/json; charset=utf-8',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',ico:'image/x-icon',woff2:'font/woff2'}[path.extname(target).slice(1).toLowerCase()]||'application/octet-stream'; const data=await fs.readFile(target);res.writeHead(200,{'content-type':mime,'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self' data: blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'none'; frame-ancestors 'self'"});return res.end(data); }
    if(req.method==='GET' && (url.pathname==='/'||url.pathname==='/index.html'))return send(res,200,await fs.readFile(path.join(publicDir,'index.html'),'utf8'),{'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});
    return send(res,404,'Not found.');
  } catch(error) { send(res,500,{error:safeError(error)}); }
});
server.listen(port,host,()=>console.log(`Wave Master listening at http://${host}:${port}`));
process.on('SIGINT',()=>{server.close(()=>process.exit(0));});
