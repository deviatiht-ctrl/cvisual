@echo off
setlocal EnableDelayedExpansion
title VISUAL. Local Photo Bridge
color 0E
echo ============================================================
echo   VISUAL. - Local Photo Bridge (Selection Client)
echo ============================================================
echo.

set "SHOOT_DIR="
set /p "SHOOT_DIR=Glissez votre dossier de photos ici puis appuyez sur Entree: "
if not defined SHOOT_DIR (
    echo [ERREUR] Aucun dossier fourni.
    pause
    exit /b 1
)
set "SHOOT_DIR=!SHOOT_DIR:"=!"

if not exist "!SHOOT_DIR!\" (
    echo [ERREUR] Dossier introuvable: !SHOOT_DIR!
    pause
    exit /b 1
)

echo.
echo [1/3] Verification de Pillow (compression + filigrane obligatoires)...
python -c "import PIL" 2>nul
if errorlevel 1 (
    echo Installation de Pillow...
    pip install --quiet pillow
    python -c "import PIL" 2>nul
    if errorlevel 1 (
        echo [ERREUR] Impossible d'installer Pillow. Le serveur refuse de demarrer sans filigrane.
        pause
        exit /b 1
    )
)

echo [2/3] Demarrage du serveur local sur http://localhost:8787 ...
start "Visual Photo Bridge Server" /min python "%~dp0server.py" --dir "!SHOOT_DIR!" --port 8787
timeout /t 2 /nobreak >nul

echo [3/3] Ouverture du tunnel HTTPS Cloudflare...
echo.
where cloudflared >nul 2>nul
if errorlevel 1 (
    echo [INFO] cloudflared n'est pas encore installe.
    echo Installez-le en 1 commande dans PowerShell:
    echo     winget install --id Cloudflare.cloudflared
    echo.
    echo En attendant, le serveur local tourne sur: http://localhost:8787
    pause
    exit /b 0
)

echo Copiez le lien https://xxxx.trycloudflare.com ci-dessous
echo et collez-le dans Admin ^> Selection Photos ^> Lien Bridge Laptop :
echo.
cloudflared tunnel --url http://localhost:8787
pause
