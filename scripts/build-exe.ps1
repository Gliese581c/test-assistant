# Build the Python backend. Mode onefile => dist/test-assistant.exe; Mode onedir => build\backend-dist\test-assistant\ (used inside Electron).
# Usage: powershell -ExecutionPolicy Bypass -File scripts/build-exe.ps1 [-Mode onefile|onedir] [-CleanRelease]
param([ValidateSet("onefile", "onedir")][string]$Mode = "onefile", [switch]$CleanRelease)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$pyinstallerVersion = & python -m PyInstaller --version 2>$null
if ($LASTEXITCODE -ne 0 -or -not $pyinstallerVersion) { throw "PyInstaller is required: python -m pip install pyinstaller" }
$node = (Get-Command node -ErrorAction Stop).Source
$staging = Join-Path $root "build\exe-staging"
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
$null = New-Item -ItemType Directory -Force -Path (Join-Path $staging "runtime"), (Join-Path $staging "packages\execution\worker"), (Join-Path $staging "packages\execution\browser-core"), (Join-Path $staging "resources")
Copy-Item -LiteralPath $node -Destination (Join-Path $staging "runtime\node.exe") -Force
foreach ($name in @("worker", "browser-core")) {
  $src = Join-Path $root "packages\execution\$name"
  $dst = Join-Path $staging "packages\execution\$name"
  Copy-Item -LiteralPath (Join-Path $src "src") -Destination $dst -Recurse -Force
  Copy-Item -LiteralPath (Join-Path $src "package.json") -Destination (Join-Path $dst "package.json") -Force
}
if (-not $CleanRelease) {
  # Local development builds keep optional workspace resources; clean release builds never embed them.
  $analysis = Join-Path (Split-Path -Parent $root) "local-data"
  foreach ($name in @("action-library.json")) {
    $source = Join-Path $analysis $name
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $staging "resources\$name") -Force }
  }
}
$stagedResources = Join-Path $staging "resources"
if ($CleanRelease -and (@(Get-ChildItem -LiteralPath $stagedResources -Force -Recurse -File).Count -ne 0)) { throw "CleanRelease staging resources must stay empty: $stagedResources" }
$webDir = Join-Path $root "apps\assistant\src\test_assistant\web"
$assetResourcesDir = Join-Path $root "apps\assistant\src\test_assistant\resources"
$entryScript = Join-Path $root "apps\assistant\exe_entry.py"
$distDir = if ($Mode -eq "onedir") { Join-Path $root "build\backend-dist" } else { Join-Path $root "dist" }
$workDir = Join-Path $root ("build\pyinstaller-" + $Mode)
$pyArgs = @(
  "-m", "PyInstaller", "--noconfirm", "--clean", $(if ($Mode -eq "onedir") { "--onedir" } else { "--onefile" }),
  "--name", "test-assistant", "--distpath", $distDir, "--workpath", $workDir, "--specpath", $workDir,
  "--paths", (Join-Path $root "apps\assistant\src"),
  "--exclude-module", "PyQt5",
  "--exclude-module", "PySide6",
  "--exclude-module", "PySide2",
  "--exclude-module", "PyQt6",
  "--exclude-module", "tkinter",
  "--exclude-module", "pygame",
  "--exclude-module", "matplotlib",
  "--exclude-module", "numpy",
  "--add-data", ($webDir + ";test_assistant\web"),
  "--add-data", ($assetResourcesDir + ";test_assistant\resources"),
  "--add-data", ((Join-Path $staging "packages") + ";packages"),
  "--add-data", ((Join-Path $staging "runtime") + ";runtime"),
  "--add-data", ((Join-Path $staging "resources") + ";resources"),
  $entryScript
)
if ($Mode -eq "onefile") { $pyArgs = @("-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", "--runtime-tmpdir", ".", "--console") + $pyArgs[4..($pyArgs.Length - 1)] } else { $pyArgs = @("-m", "PyInstaller", "--noconfirm", "--clean", "--console") + $pyArgs[4..($pyArgs.Length - 1)] }
& python @pyArgs
if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed (exit $LASTEXITCODE)" }
$artifact = if ($Mode -eq "onedir") { Join-Path $distDir "test-assistant\test-assistant.exe" } else { Join-Path $distDir "test-assistant.exe" }
if (-not (Test-Path -LiteralPath $artifact)) { throw "Executable not found: $artifact" }
Write-Host ("Built " + $artifact)

