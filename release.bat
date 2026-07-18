@echo off
setlocal enabledelayedexpansion
title GitConnector - Release (protected / obfuscated)
cd /d "%~dp0desktop"

echo ==================================================
echo   GitConnector Desktop - Release (code-protected)
echo ==================================================
echo.
echo [1/3] Installing dependencies...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail

echo.
echo [2/3] Building + obfuscating app code...
call npm run release
if errorlevel 1 goto :fail

echo.
echo [3/3] Zipping protected build...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; $s='%~dp0desktop\release\GitConnector Desktop-win32-x64'; $z='%~dp0GitConnector-Desktop-release.zip'; if(Test-Path $z){Remove-Item $z -Force}; [System.IO.Compression.ZipFile]::CreateFromDirectory($s,$z,'Optimal',$true); Write-Host ('ZIP: '+$z+'  ('+[math]::Round((Get-Item $z).Length/1MB,1)+' MB)')"

echo.
echo ==================================================
echo   DONE (protected).
echo   Share: GitConnector-Desktop-release.zip
echo   IMPORTANT: run the .exe once and verify it works
echo   before selling (obfuscation changed the code).
echo ==================================================
echo.
pause
exit /b 0

:fail
echo.
echo *** RELEASE BUILD FAILED - see the messages above. ***
echo.
pause
exit /b 1
