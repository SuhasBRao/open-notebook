@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\local-stop.ps1"
if errorlevel 1 (
    echo.
    echo Failed to stop Open Notebook.
    pause
    exit /b 1
)
