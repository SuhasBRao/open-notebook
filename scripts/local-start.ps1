# Starts Open Notebook natively on Windows: API (5055), worker, frontend (3001).
# Prerequisite: SurrealDB on 127.0.0.1:8000 (see docs/7-DEVELOPMENT/local-windows-setup.md).
# Usage: .\scripts\local-start.ps1 [-Portless]   |   stop: .\scripts\local-stop.ps1
param(
    [switch]$Portless
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
New-Item -ItemType Directory -Force logs | Out-Null

if (-not (Test-Path .env)) {
    throw "Missing .env in $root. Copy .env from your setup before running local-start.ps1."
}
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
if (-not (Test-Path $py)) {
    Write-Host 'Missing .venv; running uv sync...'
    uv sync
}
$frontendDir = Join-Path $root 'frontend'
if (-not (Test-Path (Join-Path $frontendDir 'node_modules\.bin\next.cmd'))) {
    Write-Host 'Missing frontend dependencies; running npm install...'
    Push-Location $frontendDir
    try { npm.cmd install } finally { Pop-Location }
}
if (-not (Test-NetConnection -ComputerName 127.0.0.1 -Port 8000 -InformationLevel Quiet -WarningAction SilentlyContinue)) {
    Write-Host 'Starting SurrealDB container in WSL...'
    wsl -d Ubuntu -- docker start on-surrealdb | Out-Null
}

if ($Portless -and -not $env:API_URL) {
    # Proxy /api/* through Next.js rewrites so HTTPS .localhost doesn't hit plain-HTTP :5055.
    $env:API_URL = '/api'
}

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

if ($Portless) {
    if (-not (Get-Command openssl -ErrorAction SilentlyContinue)) {
        foreach ($sslDir in @('C:\Program Files\Git\mingw64\bin', 'C:\Program Files\Git\usr\bin')) {
            if (Test-Path (Join-Path $sslDir 'openssl.exe')) {
                $env:PATH = "$sslDir;$env:PATH"
                break
            }
        }
    }
    $portlessCmd = Join-Path $frontendDir 'node_modules\.bin\portless.cmd'
    if (Test-Path $portlessCmd) {
        if (-not (Test-NetConnection -ComputerName 127.0.0.1 -Port 443 -InformationLevel Quiet -WarningAction SilentlyContinue)) {
            $procs += Start-Process $portlessCmd -ArgumentList 'proxy', 'start', '--foreground' -WorkingDirectory $frontendDir `
                -RedirectStandardOutput logs\portless.out -RedirectStandardError logs\portless.err -WindowStyle Hidden -PassThru
            for ($j = 0; $j -lt 15; $j++) {
                Start-Sleep 1
                if (Test-NetConnection -ComputerName 127.0.0.1 -Port 443 -InformationLevel Quiet -WarningAction SilentlyContinue) { break }
            }
        }
        & $portlessCmd alias open-notebook 3001 | Out-Null
    } else {
        Write-Warning 'portless not found in frontend\node_modules\.bin; run npm install in frontend\.'
    }
}

$procs.Id | Set-Content logs\pids.txt
$uiOk = $false
for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep 1
    try {
        Invoke-WebRequest http://localhost:3001 -UseBasicParsing -TimeoutSec 2 | Out-Null
        $uiOk = $true
        break
    } catch {}
}
if ($uiOk) {
    if ($Portless) {
        Write-Host 'Started. UI: https://open-notebook.localhost (also http://localhost:3001)  API docs: http://localhost:5055/docs'
    } else {
        Write-Host 'Started. UI: http://localhost:3001  API docs: http://localhost:5055/docs'
    }
} else {
    Write-Warning 'UI did not respond on http://localhost:3001 within 60s. Check logs\frontend.err and logs\api.err.'
}
