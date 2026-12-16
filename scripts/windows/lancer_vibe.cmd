@echo off
rem Lanceur de Vibe : ouvre toujours la version deployee la plus recente
rem (le dossier vibe-app-N au plus grand N), en ignorant un deploiement en cours.
setlocal enabledelayedexpansion
set "RACINE=%~dp0"
set "MEILLEUR=-1"
for /f "delims=" %%D in ('dir /b /ad "%RACINE%vibe-app-*" 2^>nul ^| findstr /r /x "vibe-app-[0-9][0-9]*"') do (
    set "NOM=%%D"
    set "NUM=!NOM:vibe-app-=!"
    if exist "%RACINE%%%D\vibe.exe" if not exist "%RACINE%%%D\deploiement-en-cours.txt" (
        if !NUM! GTR !MEILLEUR! set "MEILLEUR=!NUM!"
    )
)
if "%MEILLEUR%"=="-1" (
    echo Aucune version de Vibe n'est deployee dans %RACINE%
    echo Lance DEPLOYER_VIBE.bat depuis le depot.
    pause
    exit /b 1
)
start "" /d "%RACINE%vibe-app-%MEILLEUR%" "%RACINE%vibe-app-%MEILLEUR%\vibe.exe" %*
