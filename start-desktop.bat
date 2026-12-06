@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [haoAgent] Starting Electron Desktop Client...
echo [haoAgent] If Daemon (18790) is already running, Electron will reuse it automatically.
pnpm dev:desktop
pause
