@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\local-start.ps1" -Portless
if errorlevel 1 (
    echo.
    echo Failed to start Open Notebook with Portless. See logs\ for details.
    pause
    exit /b 1
)
start "" "https://open-notebook.localhost"
