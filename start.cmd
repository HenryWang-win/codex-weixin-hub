@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1 || goto neednode
where npm.cmd >nul 2>&1 || goto neednode
node -e "if (Number(process.versions.node.split('.')[0])<24) process.exit(1)" || goto neednode
if not exist "node_modules\@openai\codex\bin\codex.js" (
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 goto failed
)
node node_modules\@openai\codex\bin\codex.js --version || goto failed
node node_modules\@openai\codex\bin\codex.js login status >nul 2>&1
if errorlevel 1 (
  call npm.cmd run login
  if errorlevel 1 goto failed
)
call npm.cmd start
if errorlevel 1 goto failed
exit /b 0
:neednode
echo Install Node.js 24 LTS or later from https://nodejs.org/ and try again.
pause
exit /b 1
:failed
echo Check the error above. For a fresh install run: npm.cmd ci --ignore-scripts
pause
exit /b 1
