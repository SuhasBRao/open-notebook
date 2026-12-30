@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\local-start.ps1"
if errorlevel 1 (
    echo.
    echo Failed to start Open Notebook. See logs\ for details.
    pause
    exit /b 1
)
start "" "http://localhost:3001"
