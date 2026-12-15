<#
.SYNOPSIS
    One-command production deploy for MeshHQ on Cloudflare Free Tier (Windows PowerShell 5.1):
      1) Validate frozen JSON contracts
      2) Apply remote D1 migrations (wrangler d1 migrations apply --remote)
      3) Deploy Edge Worker + SQLite SprintRoomDO (wrangler deploy)
      4) Typecheck, build, and deploy Dashboard SPA to Cloudflare Pages (wrangler pages deploy)
      5) Cross-compile zero-CGO mesh-daemon binaries for Windows & Linux
#>
[CmdletBinding()]
param(
    [string]$D1DatabaseName = "meshhq-db",
    [string]$PagesProjectName = "meshhq-dashboard",
    [string]$PagesBranch = "main",
    [switch]$SkipDaemonBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EdgeDir = Join-Path $RepoRoot "edge"
$DaemonDir = Join-Path $RepoRoot "daemon"
$DashboardDir = Join-Path $RepoRoot "dashboard"

Write-Host "[MeshHQ] Step 1/5: Validating frozen V2 contracts & integration manifests..." -ForegroundColor Cyan
Push-Location $RepoRoot
try {
    node -e "for (const f of ['contracts/protocol.schema.json','contracts/mcp-tools.schema.json','contracts/project.schema.json']) { JSON.parse(require('fs').readFileSync(f, 'utf8')); } console.log('All V2 contract JSON schemas parsed cleanly.');"
    if ($LASTEXITCODE -ne 0) { throw "Contract schema validation failed" }
    if (Test-Path "integrations\validate.mjs") {
        node integrations\validate.mjs
        if ($LASTEXITCODE -ne 0) { throw "Integration manifest validation failed" }
    }
}
finally {
    Pop-Location
}

Write-Host "[MeshHQ] Step 2/5: Applying remote Cloudflare D1 migrations ($D1DatabaseName)..." -ForegroundColor Cyan
Push-Location $EdgeDir
if (-not (Test-Path "node_modules")) {
    npm ci
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "edge npm ci failed" }
}
npm run typecheck
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "edge typecheck failed" }
npx wrangler d1 migrations apply $D1DatabaseName --remote
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "wrangler d1 migrations apply failed" }

Write-Host "[MeshHQ] Step 3/5: Deploying Cloudflare Edge Worker & SprintRoomDO..." -ForegroundColor Cyan
npx wrangler deploy
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "wrangler deploy failed" }
Pop-Location

Write-Host "[MeshHQ] Step 4/5: Building & deploying Dashboard SPA to Cloudflare Pages ($PagesProjectName)..." -ForegroundColor Cyan
Push-Location $DashboardDir
if (-not (Test-Path "node_modules")) {
    npm ci
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "dashboard npm ci failed" }
}
npm run typecheck
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "dashboard typecheck failed" }
npm run build
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "dashboard build failed" }
npx wrangler pages deploy dist --project-name $PagesProjectName --branch $PagesBranch
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "wrangler pages deploy failed" }
Pop-Location

if (-not $SkipDaemonBuild -and (Test-Path (Join-Path $DaemonDir "go.mod"))) {
    Write-Host "[MeshHQ] Step 5/5: Cross-compiling zero-CGO mesh-daemon binaries (Windows + Linux)..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path (Join-Path $DaemonDir "bin") | Out-Null
    Push-Location $DaemonDir
    $env:CGO_ENABLED = "0"
    $env:GOOS = "windows"; $env:GOARCH = "amd64"
    go build -trimpath -ldflags="-s -w" -o bin/mesh-daemon-windows-amd64.exe ./cmd/mesh-daemon
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "Windows mesh-daemon build failed" }

    $env:GOOS = "linux"; $env:GOARCH = "amd64"
    go build -trimpath -ldflags="-s -w" -o bin/mesh-daemon-linux-amd64 ./cmd/mesh-daemon
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "Linux mesh-daemon build failed" }
    Remove-Item Env:GOOS, Env:GOARCH -ErrorAction SilentlyContinue
    Pop-Location
}

Write-Host "[MeshHQ] Deployment complete! Edge Worker + D1 + Pages SPA deployed on Cloudflare Free Tier." -ForegroundColor Green
