@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
echo [haoAgent] Starting Electron Desktop Client...
echo [haoAgent] If Daemon (18790) is already running, Electron will reuse it automatically.

where pnpm >nul 2>nul
if errorlevel 1 goto use_corepack
call pnpm dev:desktop
goto finish

:use_corepack
where corepack >nul 2>nul
if errorlevel 1 goto install_pnpm
echo [haoAgent] pnpm is missing from PATH. Trying Corepack...
call corepack pnpm --version >nul
if errorlevel 1 goto install_pnpm
call corepack pnpm --filter @haoagent/desktop dev
goto finish

:install_pnpm
echo [haoAgent] haoAgent requires Node.js 22.5.0 or later. 1>&2
echo [haoAgent] Install pnpm with npm install --global pnpm@10, then run this launcher again. 1>&2

:finish
set "exitCode=%errorlevel%"
pause
exit /b %exitCode%
