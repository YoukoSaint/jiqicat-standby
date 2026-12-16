param(
  [string]$SourceDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$TargetDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\jiqicat-standby'),
  [switch]$RestartSidecar
)

$ErrorActionPreference = 'Stop'

Write-Host "Deploying jiqicat-standby plugin..."
Write-Host "  Source: $SourceDir"
Write-Host "  Target: $TargetDir"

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
    if (Test-Path $src -PathType Container) {
      # Copy directory contents in-place so running sidecar cwd handle on Windows never blocks updates
      $files = Get-ChildItem -Path $src -Recurse -File
      foreach ($f in $files) {
        $rel = $f.FullName.Substring($src.Length).TrimStart('\', '/')
        $destFile = Join-Path $dst $rel
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destFile) | Out-Null
        Copy-Item -Path $f.FullName -Destination $destFile -Force
      }
    } else {
      Copy-Item -Path $src -Destination $dst -Force
    }
  }
}

if ($RestartSidecar) {
  $serverInfoPath = Join-Path $env:USERPROFILE '.gemini\antigravity\sidecar_data\jiqicat-standby\standby-daemon\data\server_info.json'
  if (Test-Path $serverInfoPath) {
    try {
      $info = Get-Content $serverInfoPath -Raw | ConvertFrom-Json
      if ($info.pid) {
        Write-Host "Restarting running sidecar PID=$($info.pid) (Antigravity restart_policy=always will relaunch it)..."
        Stop-Process -Id $info.pid -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
}

Write-Host "Deploy complete!"
Get-ChildItem -Path $TargetDir -Recurse -File | ForEach-Object {
  $_.FullName.Substring($TargetDir.Length + 1)
}
