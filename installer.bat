@echo off
setlocal
title GitConnector - Installer (.exe Setup, NSIS)
cd /d "%~dp0desktop"

echo ==================================================
echo   GitConnector Desktop - Installer (Setup .exe)
echo ==================================================
echo.
echo [1/2] Installing dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo.
echo [2/2] Building installer with electron-builder...
set CSC_IDENTITY_AUTO_DISCOVERY=false
call npm run dist
if errorlevel 1 goto :fail

echo.
echo ==================================================
echo   DONE - see desktop\release for:
echo     "GitConnector Desktop Setup x.x.x.exe"
echo ==================================================
echo.
pause
exit /b 0

:fail
echo.
echo *** Installer build failed. ***
echo If you saw "Cannot create symbolic link", Windows is blocking
echo symlink creation. Fix (one-time), then run this again:
echo   - Enable Developer Mode:
echo       Settings ^> Privacy ^& Security ^> For developers ^> Developer Mode = On
echo   - OR right-click this file and "Run as administrator".
echo.
pause
exit /b 1
