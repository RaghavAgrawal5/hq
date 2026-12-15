<#
.SYNOPSIS
    Start the full MeshHQ V2 3-tier local development stack on Windows PowerShell 5.1:
      1) Cloudflare Edge Worker + SQLite SprintRoomDO/@monitor & D1 (wrangler dev on :8787)
      2) Go local mesh-daemon (8-tool MCP Streamable HTTP on :4789 + Named Pipe IPC)
      3) 100% Read-Only Meta Astryx Observability Console SPA (Vite dev server on :5173)
#>
[CmdletBinding()]
param(
    [string]$D1DatabaseName = "meshhq-db",
    [string]$EdgePort = "8787",
    [string]$McpAddr = "127.0.0.1:4789",
    [switch]$SkipDaemon
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EdgeDir = Join-Path $RepoRoot "edge"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DashboardDir = Join-Path $RepoRoot "dashboard"

Write-Host "[MeshHQ] Starting local development stack from $RepoRoot" -ForegroundColor Cyan

# 1. Apply local D1 migrations before starting wrangler dev
if (Test-Path (Join-Path $EdgeDir "package.json")) {
    Write-Host "[MeshHQ] Ensuring edge dependencies & local D1 migrations..." -ForegroundColor Yellow
    Push-Location $EdgeDir
    if (-not (Test-Path "node_modules")) {
        npm install
        if ($LASTEXITCODE -ne 0) { Pop-Location; throw "edge npm install failed" }
    }
    npx wrangler d1 migrations apply $D1DatabaseName --local
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Local D1 migration reported non-zero exit ($LASTEXITCODE); continuing if DB binding differs."
    }
    Pop-Location
}

# 2. Build Go mesh-daemon (CGO_ENABLED=0)
$DaemonBin = Join-Path $DaemonDir "bin\mesh-daemon.exe"
if (-not $SkipDaemon -and (Test-Path (Join-Path $DaemonDir "go.mod"))) {
    Write-Host "[MeshHQ] Building mesh-daemon (CGO_ENABLED=0)..." -ForegroundColor Yellow
    New-Item -ItemType Directory -Force -Path (Join-Path $DaemonDir "bin") | Out-Null
    Push-Location $DaemonDir
    $env:CGO_ENABLED = "0"
    go build -o $DaemonBin ./cmd/mesh-daemon
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "go build mesh-daemon failed" }
    Pop-Location
}

# 3. Ensure dashboard dependencies
if (Test-Path (Join-Path $DashboardDir "package.json")) {
    Push-Location $DashboardDir
    if (-not (Test-Path "node_modules")) {
        Write-Host "[MeshHQ] Installing dashboard dependencies..." -ForegroundColor Yellow
        npm install
        if ($LASTEXITCODE -ne 0) { Pop-Location; throw "dashboard npm install failed" }
    }
    Pop-Location
}

$Procs = @()
try {
    if (Test-Path (Join-Path $EdgeDir "package.json")) {
        Write-Host "[MeshHQ] Launching Edge Worker (wrangler dev --port $EdgePort)..." -ForegroundColor Green
        $edgeProc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "npx wrangler dev --port $EdgePort" -WorkingDirectory $EdgeDir -PassThru -NoNewWindow
        $Procs += $edgeProc
        Start-Sleep -Seconds 2
    }

    if (-not $SkipDaemon -and (Test-Path $DaemonBin)) {
        Write-Host "[MeshHQ] Launching mesh-daemon run (MCP: http://$McpAddr/mcp)..." -ForegroundColor Green
        $env:MESHHQ_EDGE_URL = "http://127.0.0.1:$EdgePort"
        $env:MESHHQ_MCP_ADDR = $McpAddr
        $daemonProc = Start-Process -FilePath $DaemonBin -ArgumentList "run" -WorkingDirectory $RepoRoot -PassThru -NoNewWindow
        $Procs += $daemonProc
    }

    if (Test-Path (Join-Path $DashboardDir "package.json")) {
        Write-Host "[MeshHQ] Launching Dashboard SPA (npm run dev -> http://localhost:5173)..." -ForegroundColor Green
        Push-Location $DashboardDir
        npm run dev
        Pop-Location
    } else {
        Write-Host "[MeshHQ] Dashboard not present yet; press Ctrl+C to stop Edge & Daemon." -ForegroundColor Yellow
        Wait-Process -Id ($Procs | ForEach-Object { $_.Id })
    }
}
finally {
    Write-Host "`n[MeshHQ] Shutting down background processes..." -ForegroundColor Cyan
    foreach ($p in $Procs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
