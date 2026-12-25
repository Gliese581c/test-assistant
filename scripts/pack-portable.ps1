# Stream SourceDir into a portable ZIP whose single top-level directory is TopDirectory (default test-assistant/).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/pack-portable.ps1 -SourceDir <win-unpacked> -ZipPath <file.zip> [-TopDirectory test-assistant]
param(
  [Parameter(Mandatory = $true)][string]$SourceDir,
  [Parameter(Mandatory = $true)][string]$ZipPath,
  [string]$TopDirectory = "test-assistant",
  [ValidateSet("Optimal", "Fastest", "NoCompression")][string]$CompressionLevel = "Optimal"
)
$ErrorActionPreference = "Stop"
if ($TopDirectory -notmatch '^[a-z0-9][a-z0-9-]*$') { throw "TopDirectory must be a simple lowercase directory name: $TopDirectory" }
$source = (Resolve-Path -LiteralPath $SourceDir).Path.TrimEnd('\', '/')
if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "SourceDir is not a directory: $SourceDir" }
$zipFull = [IO.Path]::GetFullPath($ZipPath)
if (Test-Path -LiteralPath $zipFull) { throw "ZipPath already exists; refusing to overwrite: $zipFull" }
$parent = Split-Path -Parent $zipFull
if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Force -Path $parent }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$level = [IO.Compression.CompressionLevel]::$CompressionLevel
$prefix = $TopDirectory + '/'
$fileCount = 0
try {
  $archive = [IO.Compression.ZipFile]::Open($zipFull, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8)
  try {
    [void]$archive.CreateEntry($prefix, $level)
    foreach ($dir in @(Get-ChildItem -LiteralPath $source -Recurse -Force -Directory)) {
      $relative = $dir.FullName.Substring($source.Length + 1).Replace('\', '/')
      [void]$archive.CreateEntry($prefix + $relative + '/', $level)
    }
    foreach ($file in @(Get-ChildItem -LiteralPath $source -Recurse -Force -File)) {
      $relative = $file.FullName.Substring($source.Length + 1).Replace('\', '/')
      if ([string]::IsNullOrWhiteSpace($relative)) { throw "Could not compute relative path: $($file.FullName)" }
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $prefix + $relative, $level)
      $fileCount += 1
    }
  } finally { $archive.Dispose() }
} catch {
  if (Test-Path -LiteralPath $zipFull) { Remove-Item -LiteralPath $zipFull -Force -ErrorAction SilentlyContinue }
  throw
}
Write-Host ("Packed portable zip: " + $zipFull + " (" + $fileCount + " files, top-level " + $prefix + ", " + (Get-Item -LiteralPath $zipFull).Length + " bytes)")
