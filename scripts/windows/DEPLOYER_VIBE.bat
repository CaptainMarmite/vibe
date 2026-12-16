@echo off
rem Double-clic : compile Vibe et le deploie dans un nouveau dossier, sans reinstaller.
rem Pour deployer ailleurs que %USERPROFILE%\VIBE, change la ligne DESTINATION.
set "DESTINATION=%USERPROFILE%\VIBE"

tasklist /fi "imagename eq vibe.exe" 2>nul | find /i "vibe.exe" >nul
if not errorlevel 1 (
    echo.
    echo Vibe est ouvert. Ferme-le, y compris dans la barre des taches pres de l'horloge,
    echo puis relance DEPLOYER_VIBE.bat.
    echo.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deployer_vibe.ps1" -Destination "%DESTINATION%" %*
echo.
pause
