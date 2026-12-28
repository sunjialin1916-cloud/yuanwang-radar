# Hidden Windows launcher used by the logon scheduled task.
# Keep this file ASCII-only: it is run by Windows PowerShell 5.1.
param([int]$Port = 0)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

# install-task.ps1 passes -Port so the scheduled task listens on the requested port.
# 0 (default) keeps the previous behavior: let src/server.mjs use MARKET_PORT / config default.
if ($Port -gt 0) { $env:MARKET_PORT = "$Port" }

$runtime = Join-Path $root 'runtime'
if (-not (Test-Path -LiteralPath $runtime)) {
  New-Item -ItemType Directory -Path $runtime -Force | Out-Null
}
$log = Join-Path $runtime 'server.log'
if (Test-Path -LiteralPath $log) {
  $item = Get-Item -LiteralPath $log
  if ($item.Length -gt 5MB) {
    Move-Item -LiteralPath $log -Destination ($log + '.1') -Force
  }
}

$nodePath = 'node'
$nodeFile = Join-Path $runtime 'node-path.txt'
if (Test-Path -LiteralPath $nodeFile) {
  $saved = (Get-Content -LiteralPath $nodeFile -Raw -ErrorAction SilentlyContinue).Trim()
  if ($saved -and (Test-Path -LiteralPath $saved)) { $nodePath = $saved }
}

# Decode Node's UTF-8 output explicitly, then append as UTF-8 so the log
# remains readable instead of inheriting the legacy Windows code page.
& $nodePath (Join-Path $root 'src\server.mjs') 2>&1 | ForEach-Object {
  Add-Content -LiteralPath $log -Value ([string]$_) -Encoding UTF8
}
