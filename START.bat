@echo off
title Stone AI - Job Automation
echo.
echo  ==========================================
echo   Stone AI Job Automation - Starting...
echo  ==========================================
echo.

set "NODE_DIR="
for /d %%D in ("%LOCALAPPDATA%\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v*-win-x64") do set "NODE_DIR=%%~fD"
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"

cd /d "%~dp0"
node server.js
pause
