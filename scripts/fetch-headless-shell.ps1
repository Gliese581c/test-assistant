# Download the pinned official Chrome for Testing headless-shell archive and verify the clean build cache.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/fetch-headless-shell.ps1 [-Destination <clean revision directory>]
param([string]$Destination = "")
$ErrorActionPreference = "Stop"
$revision = "chromium_headless_shell-1223"
$cftVersion = "148.0.7778.96"
$url = "https://cdn.playwright.dev/builds/cft/$cftVersion/win64/chrome-headless-shell-win64.zip"
$archiveSha256 = "492367A1CD439403CCB82ADEB47B02B17965E3DCD5FBAF2D8FA3ECA34941496A"
$exeSha256 = "2D8F2ABAD1A0F2998AAF861967C374D4AAD6A104916B8794318760ED35DB772F"
$expectedFiles = 292
$expectedBytes = [int64]280324007
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Destination)) {
  $Destination = Join-Path $root "build\browser\$revision"
} elseif (-not [IO.Path]::IsPathRooted($Destination)) {
  $Destination = Join-Path $root $Destination
}
$Destination = [IO.Path]::GetFullPath($Destination)
$exeRelative = "chrome-headless-shell-win64\chrome-headless-shell.exe"
function Test-BrowserPayload([string]$Directory) {
  $exe = Join-Path $Directory $exeRelative
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }
  foreach ($marker in @("DEPENDENCIES_VALIDATED", "INSTALLATION_COMPLETE")) {
    $markerPath = Join-Path $Directory $marker
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $markerPath).Length -ne 0) { return $false }
  }
  $files = @(Get-ChildItem -LiteralPath $Directory -Recurse -Force -File)
  $bytes = ($files | Measure-Object -Property Length -Sum).Sum
  if ($files.Count -ne $expectedFiles -or [int64]$bytes -ne $expectedBytes) { return $false }
  if (@($files | Where-Object { $_.Name -in @("debug.log", "chrome_debug.log") }).Count -ne 0) { return $false }
  return ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -eq $exeSha256)
}
if (Test-BrowserPayload $Destination) {
  Write-Host "Bundled browser cache verified: $Destination ($expectedFiles files, $expectedBytes bytes)"
  exit 0
}
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$archive = Join-Path $tempRoot "chrome-headless-shell-win64-$cftVersion.zip"
if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
try {
  Write-Host "Downloading $url"
  & curl.exe -sS -L --fail --retry 4 --retry-delay 3 --max-time 300 -A "test-assistant-release-build" -o $archive $url
  if ($LASTEXITCODE -ne 0) { throw "chrome-headless-shell download failed (curl exit $LASTEXITCODE)" }
  $archiveSize = (Get-Item -LiteralPath $archive).Length
  if ($archiveSize -ne 117889502) { throw "chrome-headless-shell archive size mismatch: $archiveSize" }
  $archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
  if ($archiveHash -ne $archiveSha256) { throw "chrome-headless-shell archive SHA-256 mismatch: $archiveHash" }
  if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Recurse -Force }
  $null = New-Item -ItemType Directory -Force -Path $Destination
  Expand-Archive -LiteralPath $archive -DestinationPath $Destination -Force
  # The official ZIP has 290 files. Playwright also writes these two zero-byte markers after installation.
  $null = New-Item -ItemType File -Force -Path (Join-Path $Destination "DEPENDENCIES_VALIDATED"), (Join-Path $Destination "INSTALLATION_COMPLETE")
} finally {
  if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
}
if (-not (Test-BrowserPayload $Destination)) { throw "Bundled browser cache verification failed after download: $Destination" }
Write-Host "Bundled browser ready: $Destination ($expectedFiles files, $expectedBytes bytes, exe sha256 $exeSha256)"
