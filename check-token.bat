@echo off
setlocal
title GitConnector - Check release tokens
cd /d "%~dp0desktop"
node build/check-token.js
echo.
pause
