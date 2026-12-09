# Wave Master

Wave Master is a local-first AI app-building workbench. It calls the model you configure, creates real project files, keeps an event log, provides a sandboxed HTML preview, and exports project source as a ZIP. It binds only to `127.0.0.1`.

## Start

Requires Node.js 20 or newer. No npm packages are needed. On Windows, double-click `Start-Wave-Master.cmd`. It opens a server window and launches Wave Master in your browser. Keep the server window open while using the app. You can also run `npm start` from this folder and open `http://127.0.0.1:4173` yourself.

## Load provider keys from `.env`

The project includes an ignored, blank `.env` file for local use and a safe `.env.example` template for GitHub. Add newly rotated keys to `.env`, then restart the server. Supported names are `OPENAI_API_KEY`, `GEMINI_API_KEY`, `KIMI_API_KEY`, and `OPENROUTER_API_KEY`. Optional endpoint variables are listed in `.env.example`. The server reads these values locally and does not return them to the browser. Never commit `.env` or reuse keys that were posted in chat.

## Model connections

Open **Model Library** in the app. Connect a local Ollama or LM Studio server, or add an API key for OpenAI, Gemini, Kimi, OpenRouter, or another OpenAI-compatible endpoint. The server checks the connection by requesting the available model list. Select a model before starting a project.

Keys entered in the Model Library page are held in server memory only. To load keys from `.env`, copy `.env.example` to `.env`, enter newly rotated keys, and restart Wave Master. The `.env` file is ignored by Git; never commit it or share it. The server does not send keys to the browser. For local inference, Ollama defaults to `http://127.0.0.1:11434/v1` and LM Studio to `http://127.0.0.1:1234/v1`. A custom compatible endpoint can be entered in Settings.

## What works

- Planner Agent calls the selected model and returns an editable task plan.
- Coding Agent calls the selected model and writes real project files (including separate HTML, CSS, and JavaScript files) into the project workspace.
- Follow-up requests call the model again and update project files.
- Project files and model-generated events are saved under `data/projects/`.
- The preview is served in a sandboxed iframe. Source projects can be downloaded as ZIP.
- Testing Agent asks the model for tests and commands. A command is never run without explicit approval.

## Command execution limits

Wave Master runs only on your computer. Project commands run only inside Docker with network disabled, CPU/memory limits, a read-only source mount, and a temporary writable container copy. The runner image must already be present locally; it will not download an image. If Docker is unavailable, the app will say so and will not pretend commands or tests ran. The runner reports unavailable unless Docker and its local Node runner image are both present. Installing dependencies or deploying generated projects is not part of this first local version.

## Reference projects

Dyad and bolt.diy are app builders; OpenHands, OI, Antigravity CLI, AnyModelBot, and Kimi Code CLI are agent/runtimes; the Antigravity SDK is an agent framework; Kimi-Dev is a coding model. These are different integration types, not one interchangeable list of models. The Kimi CLI archive supplied earlier is marked archived; use the Kimi provider API or the current Kimi Code CLI only when its documented runtime is configured. Wave Master uses compatible interfaces and patterns, not copied interfaces or code.

## Data and safety

- Projects are stored locally in `data/projects/`.
- Keys entered in the page stay in server memory; keys loaded from `.env` stay in that ignored local file. Neither is included in project exports.
- Project HTML is displayed in a sandboxed frame with a restrictive content policy.
- Full-stack shell execution is unavailable until Docker is installed and the specific command is approved.
- Generated project instructions and model output never grant themselves extra permissions.
