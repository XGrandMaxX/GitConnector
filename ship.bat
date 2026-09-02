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
echo   This builds the installer and runs automated smoke tests against the
echo   staged, obfuscated app before publishing. Add --ask to the npm ship
echo   command when a visual change also needs a manual installer check.
echo.

call npm run ship -- %VER%
if errorlevel 1 goto :fail

rem ship.js prints the outcome itself - it knows whether anything was actually
rem published, and saying so again here could contradict it.
echo.
pause
exit /b 0

:fail
echo.
echo *** RELEASE FAILED - see the messages above. Source/artifacts may already exist. ***
echo *** If an annotated tag was published, retry with a HIGHER version number. ***
echo.
pause
exit /b 1
