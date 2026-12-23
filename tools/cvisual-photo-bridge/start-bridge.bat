@echo off
setlocal
title CVisual Photo Bridge

REM Create a Desktop shortcut automatically on first launch for 1-click access
set "VB_TARGET=%~f0"
set "VB_WORKDIR=%~dp0"
powershell -NoProfile -Command "$desk = [Environment]::GetFolderPath('Desktop'); if ($desk) { $lnk = Join-Path $desk 'CVisual Photo Bridge.lnk'; if (-not (Test-Path -LiteralPath $lnk)) { $ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($lnk); $s.TargetPath = $env:VB_TARGET; $s.WorkingDirectory = $env:VB_WORKDIR; $s.WindowStyle = 7; $s.Description = 'CVisual Pont Photo Local (Selection Client)'; $s.Save() } }" >nul 2>&1

where pythonw >nul 2>nul
if %errorlevel%==0 (
    start "" pythonw "%~dp0bridge_app.py"
    exit /b 0
)

where python >nul 2>nul
if %errorlevel%==0 (
    start "" python "%~dp0bridge_app.py"
    exit /b 0
)

echo [ERREUR] Python 3 est requis. Installez Python depuis https://www.python.org/downloads/
pause
exit /b 1
