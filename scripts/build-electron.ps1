# Build the Electron desktop app directory and wrap it in a per-user NSIS installer.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/build-electron.ps1 [-RebuildBackend] [-SkipInstaller] [-CleanRelease] [-BrowserDir <path>] [-Version <X.Y.Z>] [-MakensisPath <path>]
param([switch]$RebuildBackend, [switch]$SkipInstaller, [switch]$CleanRelease, [string]$BrowserDir = "", [string]$Version = "", [string]$MakensisPath = "")
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = (Get-Content -Raw -LiteralPath (Join-Path $root "desktop\package.json") | ConvertFrom-Json).version
}
if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { throw "Invalid release version: $Version" }
& node (Join-Path $root "scripts\release-version.mjs") --root $root --tag ("v" + $Version)
if ($LASTEXITCODE -ne 0) { throw "Release version validation failed for $Version" }
$version4 = $Version + ".0"
$installerBaseName = "TestAssistant-Setup-$Version"
$innerName = "TestAssistant-Setup-inner.exe"
$wrapperAssetsDir = Join-Path $root "build\wrapper-assets"
$expectedVersionFile = Join-Path $wrapperAssetsDir "expected-version.txt"
# Pinned win64 chrome-headless-shell snapshot (clean vendor files only; never commit or copy local runtime logs).
$browserRevision = "chromium_headless_shell-1223"
$browserExeSha256 = "2D8F2ABAD1A0F2998AAF861967C374D4AAD6A104916B8794318760ED35DB772F"
$browserExpectedFiles = 292
$browserExpectedBytes = 280324007
if ([string]::IsNullOrWhiteSpace($BrowserDir)) {
  $browserSource = Join-Path $root ("build\browser\" + $browserRevision)
} elseif ([IO.Path]::IsPathRooted($BrowserDir)) {
  $browserSource = [IO.Path]::GetFullPath($BrowserDir)
} else {
  $browserSource = [IO.Path]::GetFullPath((Join-Path $root $BrowserDir))
}
$resources = Join-Path $root "desktop\resources"
$browserTargetRoot = Join-Path $resources "browser"
$browserTarget = Join-Path $browserTargetRoot $browserRevision
$trimChars = [char[]]@("\", "/")
$stagingPrefix = $browserTargetRoot.TrimEnd($trimChars) + [IO.Path]::DirectorySeparatorChar
if ($browserSource.TrimEnd($trimChars).Equals($browserTargetRoot.TrimEnd($trimChars), [StringComparison]::OrdinalIgnoreCase) -or $browserSource.StartsWith($stagingPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw "BrowserDir must not point into the desktop browser staging directory: $browserTargetRoot"
}
$browserSourceExe = Join-Path $browserSource "chrome-headless-shell-win64\chrome-headless-shell.exe"
if (-not (Test-Path -LiteralPath $browserSourceExe -PathType Leaf)) {
  throw "Bundled browser payload not found: $browserSourceExe. Prepare build\browser\$browserRevision or pass -BrowserDir pointing to the clean $browserRevision directory."
}
$actualBrowserHash = (Get-FileHash -LiteralPath $browserSourceExe -Algorithm SHA256).Hash
if ($actualBrowserHash -ne $browserExeSha256) { throw "Unexpected chrome-headless-shell.exe SHA-256 for $browserRevision`: $actualBrowserHash" }
foreach ($relative in @("chrome-headless-shell-win64\icudtl.dat", "chrome-headless-shell-win64\v8_context_snapshot.bin", "chrome-headless-shell-win64\libEGL.dll", "chrome-headless-shell-win64\libGLESv2.dll", "chrome-headless-shell-win64\vk_swiftshader.dll", "chrome-headless-shell-win64\vulkan-1.dll", "chrome-headless-shell-win64\headless_lib_data.pak", "chrome-headless-shell-win64\headless_lib_strings.pak", "chrome-headless-shell-win64\headless_command_resources.pak", "chrome-headless-shell-win64\locales\en-US.pak", "chrome-headless-shell-win64\LICENSE.headless_shell", "chrome-headless-shell-win64\ABOUT")) {
  if (-not (Test-Path -LiteralPath (Join-Path $browserSource $relative) -PathType Leaf)) { throw "Bundled browser file missing: $relative under $browserSource" }
}
if (Test-Path -LiteralPath $browserTargetRoot) { Remove-Item -LiteralPath $browserTargetRoot -Recurse -Force }
$null = New-Item -ItemType Directory -Force -Path $browserTarget
& robocopy $browserSource $browserTarget /E /XF debug.log chrome_debug.log /NFL /NDL /NJH /NJS /NP
$browserCopyCode = $LASTEXITCODE
if ($browserCopyCode -lt 0 -or $browserCopyCode -ge 8) { throw "Bundled browser staging copy failed (robocopy exit $browserCopyCode)" }
$browserFiles = @(Get-ChildItem -LiteralPath $browserTarget -Recurse -Force -File)
$browserBytes = ($browserFiles | Measure-Object -Property Length -Sum).Sum
if ($browserFiles.Count -ne $browserExpectedFiles -or [int64]$browserBytes -ne $browserExpectedBytes) {
  throw "Bundled browser staging mismatch: expected $browserExpectedFiles files / $browserExpectedBytes bytes, got $($browserFiles.Count) files / $browserBytes bytes. Provide the clean $browserRevision snapshot."
}
$stagedBrowserExe = Join-Path $browserTarget "chrome-headless-shell-win64\chrome-headless-shell.exe"
$stagedBrowserHash = (Get-FileHash -LiteralPath $stagedBrowserExe -Algorithm SHA256).Hash
if ($stagedBrowserHash -ne $browserExeSha256) { throw "Staged chrome-headless-shell.exe SHA-256 mismatch: $stagedBrowserHash" }
Write-Host ("Bundled browser: " + $browserRevision + " (" + $browserFiles.Count + " files, " + $browserBytes + " bytes, sha256 " + $stagedBrowserHash + ") -> " + $browserTarget)
$backendDir = Join-Path $root "build\backend-dist\test-assistant"
$backendExe = Join-Path $backendDir "test-assistant.exe"
if ($RebuildBackend -or $CleanRelease -or -not (Test-Path -LiteralPath $backendExe)) {
  $backendArgs = @("-ExecutionPolicy", "Bypass", "-File", (Join-Path $root "scripts\build-exe.ps1"), "-Mode", "onedir")
  if ($CleanRelease) { $backendArgs += "-CleanRelease" }
  & powershell @backendArgs
  if ($LASTEXITCODE -ne 0) { throw "Backend build failed" }
}
$resources = Join-Path $root "desktop\resources"
$backendTarget = Join-Path $resources "backend"
$seedTarget = Join-Path $resources "seed"
if (Test-Path -LiteralPath $backendTarget) { Remove-Item -LiteralPath $backendTarget -Recurse -Force }
if ($CleanRelease -and (Test-Path -LiteralPath $seedTarget)) { Remove-Item -LiteralPath $seedTarget -Recurse -Force }
$null = New-Item -ItemType Directory -Force -Path $backendTarget, $seedTarget
Copy-Item -Path (Join-Path $backendDir "*") -Destination $backendTarget -Recurse -Force
if ($CleanRelease) {
  # Public/clean releases ship an empty seed directory; never touch or copy the local credential sources.
  if (@(Get-ChildItem -LiteralPath $seedTarget -Force -Recurse).Count -ne 0) { throw "CleanRelease seed staging must be empty: $seedTarget" }
} else {
  foreach ($pair in @(@(".test-assistant\accounts.local.tsv", "accounts.local.tsv"), @("config.local.json", "config.local.json"), @(".test-assistant\runtime.local.json", "runtime.local.json"))) {
    $source = Join-Path $root $pair[0]
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $seedTarget $pair[1]) -Force }
  }
}
$desktop = Join-Path $root "desktop"
if (-not (Test-Path -LiteralPath (Join-Path $desktop "node_modules"))) {
  & npm install --prefix $desktop --no-audit --no-fund --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
}
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
$electronVersion = "33.4.11"
$electronDist = Join-Path $root "build\electron-dist"
if (-not (Test-Path -LiteralPath (Join-Path $electronDist "electron.exe"))) {
  $zip = Get-ChildItem (Join-Path $env:LOCALAPPDATA "electron\Cache") -Recurse -Filter ("electron-v" + $electronVersion + "-win32-x64.zip") -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($zip) {
    if (Test-Path -LiteralPath $electronDist) { Remove-Item -LiteralPath $electronDist -Recurse -Force }
    $null = New-Item -ItemType Directory -Force -Path $electronDist
    Expand-Archive -LiteralPath $zip.FullName -DestinationPath $electronDist -Force
  }
}
$builder = Join-Path $desktop "node_modules\.bin\electron-builder.cmd"
$builderArgs = @("--dir", "--win", "--x64")
if (Test-Path -LiteralPath (Join-Path $electronDist "electron.exe")) { $builderArgs += ("--config.electronDist=" + $electronDist) }
Push-Location -LiteralPath $desktop
try {
  & $builder @builderArgs
  if ($LASTEXITCODE -ne 0) { throw "electron-builder pack failed (exit $LASTEXITCODE)" }
} finally { Pop-Location }
$appDir = Join-Path $desktop "release\win-unpacked"
$appExe = Join-Path $appDir "用户操作模拟台.exe"
$electronExe = Join-Path $appDir "用户操作模拟台-electron.exe"
if (-not (Test-Path -LiteralPath $appExe)) { throw "Electron executable not found: $appExe" }
$packagedBrowser = Join-Path $appDir ("resources\browser\" + $browserRevision)
if (-not (Test-Path -LiteralPath (Join-Path $packagedBrowser "chrome-headless-shell-win64\chrome-headless-shell.exe") -PathType Leaf)) { throw "Bundled browser missing from Electron output: $packagedBrowser (check desktop/package.json extraResources)" }
$packagedBrowserFiles = @(Get-ChildItem -LiteralPath $packagedBrowser -Recurse -Force -File)
$packagedBrowserBytes = ($packagedBrowserFiles | Measure-Object -Property Length -Sum).Sum
if ($packagedBrowserFiles.Count -ne $browserExpectedFiles -or [int64]$packagedBrowserBytes -ne $browserExpectedBytes) { throw "Packaged browser mismatch: expected $browserExpectedFiles files / $browserExpectedBytes bytes, got $($packagedBrowserFiles.Count) files / $packagedBrowserBytes bytes" }
if (Test-Path -LiteralPath $electronExe) { Remove-Item -LiteralPath $electronExe -Force }
Move-Item -LiteralPath $appExe -Destination $electronExe -Force
$csc = @(
  (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
  (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { throw "Windows C# compiler (csc.exe) not found" }
& $csc /nologo /codepage:65001 /target:winexe /optimize+ /r:System.Windows.Forms.dll ("/win32icon:" + (Join-Path $desktop "build\icon.ico")) ("/out:" + $appExe) (Join-Path $desktop "launcher\Program.cs")
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $appExe)) { throw "native launcher build failed (exit $LASTEXITCODE)" }
if (Test-Path -LiteralPath (Join-Path $appDir "UserOperationAssistantData")) { Remove-Item -LiteralPath (Join-Path $appDir "UserOperationAssistantData") -Recurse -Force }
if ($SkipInstaller) { Write-Host "Electron app directory ready: $appDir (installer and portable zip not regenerated)"; return }
# Rebuild the portable zip from the clean output tree with a single lowercase test-assistant/ top-level directory.
$portableZip = Join-Path $desktop "release\TestAssistant.zip"
if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
& powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $root "scripts\pack-portable.ps1") -SourceDir $appDir -ZipPath $portableZip -TopDirectory "test-assistant"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $portableZip -PathType Leaf)) { if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force -ErrorAction SilentlyContinue }; throw "portable zip creation failed (exit $LASTEXITCODE)" }
Write-Host "Portable zip: $portableZip (top-level test-assistant/)"
$mak = $null
if (-not [string]::IsNullOrWhiteSpace($MakensisPath)) {
  if (-not (Test-Path -LiteralPath $MakensisPath -PathType Leaf)) { throw "makensis.exe not found at -MakensisPath: $MakensisPath" }
  $mak = (Resolve-Path -LiteralPath $MakensisPath).Path
}
if (-not $mak) {
  $nsisCacheRoot = Join-Path $env:LOCALAPPDATA "electron-builder\Cache"
  if (Test-Path -LiteralPath $nsisCacheRoot) {
    $mak = Get-ChildItem -LiteralPath $nsisCacheRoot -Recurse -Filter "makensis.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
}
if (-not $mak) {
  $makCommand = Get-Command makensis.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($makCommand) { $mak = $makCommand.Source }
}
if (-not $mak) { throw "makensis.exe not found in electron-builder cache or PATH; install NSIS or pass -MakensisPath" }
Write-Host "makensis: $mak"
Push-Location -LiteralPath $desktop
try {
  $setup = Join-Path $desktop ("release\" + $installerBaseName + ".exe")
  if (Test-Path -LiteralPath $setup) { Remove-Item -LiteralPath $setup -Force }
  & $mak /V2 "/DAPP_VERSION=$Version" "/DAPP_VERSION_4=$version4" "build\installer.nsi"
  if ($LASTEXITCODE -ne 0) { throw "makensis failed (exit $LASTEXITCODE)" }
} finally { Pop-Location }
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) { throw "inner installer was not produced: $setup" }
$innerDir = Join-Path $resources "installer"
$null = New-Item -ItemType Directory -Force -Path $innerDir
$inner = Join-Path $innerDir $innerName
if (Test-Path -LiteralPath $inner) { Remove-Item -LiteralPath $inner -Force }
Move-Item -LiteralPath $setup -Destination $inner -Force
if (Test-Path -LiteralPath $wrapperAssetsDir) { Remove-Item -LiteralPath $wrapperAssetsDir -Recurse -Force }
$null = New-Item -ItemType Directory -Force -Path $wrapperAssetsDir
[IO.File]::WriteAllText($expectedVersionFile, $Version, (New-Object System.Text.UTF8Encoding($false)))
if ((Get-Content -Raw -LiteralPath $expectedVersionFile) -ne $Version) { throw "wrapper expected-version.txt mismatch" }
$wrapperWork = Join-Path $root "build\pyinstaller-wrapper"
if (Test-Path -LiteralPath $wrapperWork) { Remove-Item -LiteralPath $wrapperWork -Recurse -Force }
$wrapperArgs = @(
  "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile", "--windowed", "--runtime-tmpdir", ".",
  "--icon", (Join-Path $desktop "build\icon.ico"),
  "--name", $installerBaseName, "--distpath", (Join-Path $desktop "release"), "--workpath", $wrapperWork, "--specpath", $wrapperWork,
  "--add-data", ($inner + ";."),
  "--add-data", ($expectedVersionFile + ";."),
  (Join-Path $desktop "installer_wrapper.py")
)
& python @wrapperArgs
if ($LASTEXITCODE -ne 0) { throw "installer wrapper build failed (exit $LASTEXITCODE)" }
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) { throw "final installer was not produced: $setup" }
Write-Host "Electron app: $(Join-Path $desktop "release\win-unpacked\用户操作模拟台.exe")"
Write-Host ("Installer: " + $setup + " (bootstrap wrapper; inner NSIS " + $innerName + ", expected-version.txt=" + $Version + ")")
