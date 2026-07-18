@echo off
setlocal
title GitConnector - Token for app updates
cd /d "%~dp0desktop"
node build/set-read-token.js
echo.
pause
