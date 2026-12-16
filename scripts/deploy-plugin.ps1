param(
  [string]$SourceDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\jiqicat-standby')
)

$ErrorActionPreference = 'Stop'

Write-Host "Deploying jiqicat-standby plugin..."
Write-Host "  Source: $SourceDir"
Write-Host "  Target: $TargetDir"

if (Test-Path $TargetDir) {
  Remove-Item -Path $TargetDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$copyItems = @(
  'plugin.json',
  'hooks.json',
  'README.md',
  'assets',
  'hooks',
  'skills',
  'sidecars'
)

foreach ($item in $copyItems) {
  $src = Join-Path $SourceDir $item
  $dst = Join-Path $TargetDir $item
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination $dst -Recurse -Force
  }
}

Write-Host "Deploy complete!"
Get-ChildItem -Path $TargetDir -Recurse -File | ForEach-Object {
  $_.FullName.Substring($TargetDir.Length + 1)
}
