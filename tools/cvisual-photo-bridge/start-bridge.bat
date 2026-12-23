@echo off
setlocal
title VISUAL. Photo Bridge

REM Create a Desktop shortcut automatically on first launch for 1-click access
set "SHORTCUT=%USERPROFILE%\Desktop\VISUAL Photo Bridge.lnk"
if not exist "%SHORTCUT%" (
    powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT%'); $s.TargetPath = '%~f0'; $s.WorkingDirectory = '%~dp0'; $s.WindowStyle = 7; $s.Description = 'VISUAL. Pont Photo Local (Selection Client)'; $s.Save()" >nul 2>&1
)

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
