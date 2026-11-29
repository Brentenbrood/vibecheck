@echo off
setlocal
set "VIBECHECK_NODE=node"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>&1
if not errorlevel 1 goto run
set "VIBECHECK_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if exist "%VIBECHECK_NODE%" goto run
echo Node.js 24 or newer is required to run the demo.
exit /b 1

:run
"%VIBECHECK_NODE%" "%~dp0demo.mjs"
