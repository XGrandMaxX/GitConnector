@echo off
setlocal enabledelayedexpansion
title GitConnector - Build (portable)
cd /d "%~dp0desktop"

echo ============================================
echo   GitConnector Desktop - Build (portable)
echo ============================================
echo.
echo [1/3] Installing dependencies (fast if already installed)...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo.
echo [2/3] Building app + icon...
call npm run portable
if errorlevel 1 goto :fail

echo.
echo [3/3] Zipping for sharing...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; $s='%~dp0desktop\release\GitConnector Desktop-win32-x64'; $z='%~dp0GitConnector-Desktop.zip'; if(Test-Path $z){Remove-Item $z -Force}; [System.IO.Compression.ZipFile]::CreateFromDirectory($s,$z,'Optimal',$true); Write-Host ('ZIP: '+$z+'  ('+[math]::Round((Get-Item $z).Length/1MB,1)+' MB)')"

echo.
echo ============================================
echo   DONE.
echo   Run:   desktop\release\GitConnector Desktop-win32-x64\GitConnector Desktop.exe
echo   Share: GitConnector-Desktop.zip
echo ============================================
echo.
pause
exit /b 0

:fail
echo.
echo *** BUILD FAILED - see the messages above. ***
echo.
pause
exit /b 1
