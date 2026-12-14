@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if defined ELECTRON_RUN_AS_NODE (
  echo [haoAgent] Detected ELECTRON_RUN_AS_NODE in environment; clearing it before starting Electron...
  set "ELECTRON_RUN_AS_NODE="
)
echo [haoAgent] Starting Electron Desktop Client...
echo [haoAgent] If Daemon (18790) is already running, Electron will reuse it automatically.

where pnpm >nul 2>nul
if errorlevel 1 goto use_corepack
call pnpm --version >nul 2>&1
if errorlevel 1 goto pnpm_failed
call pnpm dev:desktop
goto finish

:use_corepack
where corepack >nul 2>nul
if errorlevel 1 goto install_pnpm
echo [haoAgent] pnpm is missing from PATH. Trying Corepack...
call corepack pnpm --version >nul 2>&1
if errorlevel 1 goto pnpm_failed
call corepack pnpm --filter @haoagent/desktop dev
goto finish

:pnpm_failed
echo [haoAgent] Could not start pnpm. Older versions of Corepack may fail to verify npm signatures. 1>&2

:install_pnpm
echo [haoAgent] The desktop client requires Node.js 22.12.0 or later. 1>&2
echo [haoAgent] Install pnpm with npm install --global pnpm@10, then run this launcher again. 1>&2
echo [haoAgent] If npm reports that a Corepack pnpm command already exists, run corepack disable pnpm and retry the install. 1>&2
set "exitCode=1"
goto pause_and_exit

:finish
set "exitCode=%errorlevel%"

:pause_and_exit
pause
exit /b %exitCode%
