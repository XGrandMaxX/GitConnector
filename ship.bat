@echo off
setlocal
title GitConnector - Ship a release
cd /d "%~dp0desktop"

if "%~1"=="" (
  echo.
  echo   Usage:  ship.bat 0.12.0
  echo.
  echo   Builds the installer, verifies it, asks you to smoke-test it,
  echo   uploads it to GitLab and tags the release.
  echo.
  echo   Required environment variables:
  echo     GITLAB_DIST_TOKEN       write token for the dist project ^(api scope^)
  echo     GITLAB_DIST_READ_TOKEN  read-only token baked into the app
  echo.
  pause
  exit /b 1
)

call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

call npm run ship -- %~1
if errorlevel 1 goto :fail

echo.
pause
exit /b 0

:fail
echo.
echo *** RELEASE FAILED - see the messages above. Nothing was uploaded unless it said so. ***
echo.
pause
exit /b 1
