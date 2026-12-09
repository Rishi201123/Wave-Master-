@echo off
setlocal
cd /d "%~dp0"
start "Wave Master Server" cmd /k "npm start"
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:4173/"
