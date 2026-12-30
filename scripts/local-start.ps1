# Starts Open Notebook natively on Windows: API (5055), worker, frontend (3001).
# Prerequisite: SurrealDB on 127.0.0.1:8000 (see docs/7-DEVELOPMENT/local-windows-setup.md).
# Usage: .\scripts\local-start.ps1   |   stop: .\scripts\local-stop.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
New-Item -ItemType Directory -Force logs | Out-Null

foreach ($line in Get-Content .env) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
        [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
    }
}
$env:API_RELOAD = 'false'
if (-not $env:SARVAM_API_KEY) {
    $env:SARVAM_API_KEY = [Environment]::GetEnvironmentVariable('SARVAM_API_KEY', 'User')
}
$env:PYTHONUTF8 = '1'
$py = Join-Path $root '.venv\Scripts\python.exe'

$procs = @()
$procs += Start-Process $py -ArgumentList 'run_api.py' -WorkingDirectory $root `
    -RedirectStandardOutput logs\api.out -RedirectStandardError logs\api.err -WindowStyle Hidden -PassThru
# The worker .exe shim can be blocked on Windows, so call its entry point directly.
$procs += Start-Process $py -ArgumentList 'scripts\run_worker.py' -WorkingDirectory $root `
    -RedirectStandardOutput logs\worker.out -RedirectStandardError logs\worker.err -WindowStyle Hidden -PassThru
$procs += Start-Process npm.cmd -ArgumentList 'run', 'dev', '--', '-p', '3001' -WorkingDirectory (Join-Path $root 'frontend') `
    -RedirectStandardOutput logs\frontend.out -RedirectStandardError logs\frontend.err -WindowStyle Hidden -PassThru

$procs += Start-Process $py -ArgumentList 'scripts\sarvam_openai_shim.py' -WorkingDirectory $root `
    -RedirectStandardOutput logs\shim.out -RedirectStandardError logs\shim.err -WindowStyle Hidden -PassThru

# Copilot OpenAI wrapper (separate project) on 127.0.0.1:3100, started only if not already up.
$wrapperDir = 'D:\Projects\DD-automation-n8n\copilot-openai-wrapper'
$up = $false
try { Invoke-RestMethod http://127.0.0.1:3100/healthz -TimeoutSec 2 | Out-Null; $up = $true } catch {}
if (-not $up -and (Test-Path $wrapperDir)) {
    $env:WRAPPER_API_KEY = $env:COPILOT_WRAPPER_API_KEY
    $env:WRAPPER_HOST = '127.0.0.1'
    $env:WRAPPER_PORT = '3100'
    $procs += Start-Process npm.cmd -ArgumentList 'start' -WorkingDirectory $wrapperDir `
        -RedirectStandardOutput logs\wrapper.out -RedirectStandardError logs\wrapper.err -WindowStyle Hidden -PassThru
}

$procs.Id | Set-Content logs\pids.txt
Write-Host 'Started. UI: http://localhost:3001  API docs: http://localhost:5055/docs'
