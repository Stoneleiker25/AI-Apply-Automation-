@echo off
title Stone AI - First Time Setup
color 0A
echo.
echo  ==========================================
echo   Stone AI - First Time Setup
echo  ==========================================
echo.

set "NODE_DIR="
for /d %%D in ("%LOCALAPPDATA%\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v*-win-x64") do set "NODE_DIR=%%~fD"
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"

:: Check Node.js
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo  [ERROR] Node.js is not installed!
    echo.
    echo  Please install Node.js from: https://nodejs.org
    echo  Download the LTS version, install it, then run this again.
    echo.
    pause
    exit /b 1
)

echo  [OK] Node.js found
echo.

:: Install packages
echo  Installing packages...
cd /d "%~dp0"
npm.cmd install
if %errorlevel% neq 0 (
    echo  [ERROR] npm install failed.
    pause
    exit /b 1
)
echo  [OK] Packages installed
echo.

:: Install Playwright browser
echo  Installing Chrome browser for automation...
npx.cmd playwright install chromium
echo  [OK] Browser installed
echo.

:: Check .env
if not exist ".env" (
    echo  [SETUP] Creating .env file...
    echo OPENAI_API_KEY=PASTE_YOUR_KEY_HERE > .env
    echo.
    echo  !! IMPORTANT: Open the .env file and replace
    echo     PASTE_YOUR_KEY_HERE with your OpenAI API key !!
    echo.
) else (
    echo  [OK] .env file found
)

echo.
echo  ==========================================
echo   Setup Complete!
echo  ==========================================
echo.
echo  To start the app, double-click START.bat
echo.
pause
