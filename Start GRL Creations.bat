@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or newer is required to run GRL Creations.
  echo Install Node.js, then double-click this file again.
  pause
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo GRL Creations needs Node.js 24 or newer. Update Node.js, then try again.
  pause
  exit /b 1
)

if exist "node_modules\vite\bin\vite.js" if exist "node_modules\yazl\index.js" goto packages_ready

echo Preparing GRL Creations packages. This may take a few minutes.
call npm install
if errorlevel 1 (
  echo Setup did not finish. Check your internet connection and try again.
  pause
  exit /b 1
)

:packages_ready
node server\launch.mjs
echo.
echo Launcher finished. Read the message above for GRL Creations's current status.
pause
