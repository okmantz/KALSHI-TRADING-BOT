@echo off
REM Starts Kalshi Quant and opens it in your web browser. Double-click this file.
setlocal
cd /d "%~dp0"
if not exist "desktop\server.mjs" cd ..
if not exist "desktop\server.mjs" (
  echo The app files are missing. Unzip the WHOLE zip first, then run this from inside the folder.
  pause
  exit /b 1
)
set "NODE=runtime\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" --version >nul 2>nul || (
  echo Node.js is needed to run from source. Install the LTS version from https://nodejs.org then run this again.
  echo Or download the ready-made Kalshi-Web-App-Windows.zip, which has it built in.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)
echo Keep this window open while you use Kalshi Quant. Close it to stop.
"%NODE%" desktop\server.mjs %*
if errorlevel 1 pause
