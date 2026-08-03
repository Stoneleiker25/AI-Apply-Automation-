@echo off
title Stone AI - Desktop Agent
echo.
echo  ==========================================
echo   AI Job Automation - Desktop Agent
echo   Chrome and your Indeed session stay on
echo   THIS computer. The dashboard only watches.
echo  ==========================================
echo.

set "NODE_DIR="
for /d %%D in ("%LOCALAPPDATA%\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v*-win-x64") do set "NODE_DIR=%%~fD"
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"

cd /d "%~dp0"
node agent.js
pause
