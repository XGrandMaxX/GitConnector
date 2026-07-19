@echo off
setlocal
title GitConnector - Ship a release
cd /d "%~dp0desktop"

rem No argument needed: the version comes from package.json, which is what the build
rem actually uses. Typing it a second time only created a way to disagree with it.
set "VER=%~1"
if "%VER%"=="" (
  for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"
)

if "%VER%"=="" (
  echo.
  echo   Could not read the version from desktop\package.json.
  echo   Is Node installed and on PATH?
  echo.
  pause
  exit /b 1
)

echo.
echo   ============================================
echo     Releasing GitConnector %VER%
echo   ============================================
echo.
echo   This builds the installer, checks it, then LAUNCHES it so you can
echo   try the app. When you have looked at it, come back here and press
echo   y to publish, or n to cancel. Nothing is uploaded before that.
echo.

call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

call npm run ship -- %VER%
if errorlevel 1 goto :fail

rem ship.js prints the outcome itself - it knows whether anything was actually
rem published, and saying so again here could contradict it.
echo.
pause
exit /b 0

:fail
echo.
echo *** RELEASE FAILED - see the messages above. Nothing was uploaded unless it said so. ***
echo.
pause
exit /b 1
