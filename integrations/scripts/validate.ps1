<#
.SYNOPSIS
    Validates all MeshHQ V2 native plugin manifests, Draft 2020-12 JSON schemas,
    canonical skill synchronization, hooks, and live V2 cross-contract alignment.
.NOTES
    Windows PowerShell 5.1 compatible.
#>
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$integrationsDir = Split-Path -Parent $scriptDir
$agyPluginDir = Join-Path $integrationsDir "antigravity-plugin"

Write-Host "=== 1/2 Running canonical MeshHQ V2 integrations validator ===" -ForegroundColor Cyan
node (Join-Path $integrationsDir "validate.mjs")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "=== 2/2 Checking optional platform CLI validators ===" -ForegroundColor Cyan
$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCmd) {
    & agy plugin validate --strict $agyPluginDir
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "SKIP: 'agy' CLI not in PATH (validated via strict Draft 2020-12 antigravity-plugin.schema.json)." -ForegroundColor Yellow
}

Write-Host "`nALL MESHHQ V2 INTEGRATION CHECKS PASSED." -ForegroundColor Green
