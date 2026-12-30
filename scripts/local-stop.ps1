# Stops the processes started by local-start.ps1 (and their children).
$root = Split-Path $PSScriptRoot -Parent
$pidFile = Join-Path $root 'logs\pids.txt'
if (Test-Path $pidFile) {
    foreach ($id in Get-Content $pidFile) { & taskkill /PID $id /T /F 2>$null | Out-Null }
    Remove-Item $pidFile
}
Write-Host 'Stopped.'
