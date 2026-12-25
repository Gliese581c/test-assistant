/** Static packaging checks for Windows encoding, launcher, data-path and artifact boundaries. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkReleaseVersions } from './release-version.mjs';
import { extractChangelogSection, listUpdaterSources } from './release-tools.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF8_WINDOWS_SOURCES = ['scripts/build-exe.ps1', 'scripts/build-electron.ps1', 'desktop/build/installer.nsi'];
const REQUIRED_IGNORES = ['/build/', 'desktop/node_modules/', 'desktop/release/', 'desktop/resources/', 'config.local.json', 'accounts.local.*'];

function readSource(repo, relativePath, errors) {
  const absolutePath = join(repo, ...relativePath.split('/'));
  if (!existsSync(absolutePath)) {
    errors.push(`${relativePath}: missing packaging source`);
    return null;
  }
  return readFileSync(absolutePath);
}

/** Return packaging invariant errors for a project root. */
export function verifyPackaging(root = DEFAULT_ROOT) {
  const errors = [];
  const repo = resolve(root);

  for (const relativePath of UTF8_WINDOWS_SOURCES) {
    const bytes = readSource(repo, relativePath, errors);
    if (bytes === null) continue;
    if (!bytes.subarray(0, 3).equals(BOM)) {
      errors.push(`${relativePath}: must start with UTF-8 BOM for Windows PowerShell 5.1/NSIS Unicode`);
    }
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      errors.push(`${relativePath}: must be valid UTF-8`);
    }
  }

  const gitignore = readSource(repo, '.gitignore', errors);
  if (gitignore !== null) {
    const lines = gitignore.toString('utf8').split(/\r?\n/);
    for (const pattern of REQUIRED_IGNORES) {
      if (!lines.includes(pattern)) errors.push(`.gitignore: missing ${pattern} (generated/runtime packaging data must stay untracked)`);
    }
  }

  const main = readSource(repo, 'desktop/main.cjs', errors)?.toString('utf8');
  if (main !== undefined) {
    for (const token of ['resolveUserData()', 'UserOperationAssistantData', 'TEST_ASSISTANT_USER_DATA', 'probeDirectory', 'requestSingleInstanceLock', 'single-instance lock unavailable']) {
      if (!main.includes(token)) errors.push(`desktop/main.cjs: missing ${token} (writable userData fallback or startup diagnostics)`);
    }
    if (!main.includes('const userData = resolveUserData();') || !main.includes("app.setPath('userData', userData);")) {
      errors.push('desktop/main.cjs: userData must be resolved to a writable directory before app.setPath');
    }
    if (!main.includes('function bundledBrowserRoot()') || !main.includes('TEST_ASSISTANT_BUNDLED_BROWSER_ROOT')) {
      errors.push('desktop/main.cjs: missing bundled browser root injection for the backend Worker');
    }
  }

  const desktopPackage = readSource(repo, 'desktop/package.json', errors)?.toString('utf8');
  if (desktopPackage !== undefined) {
    try {
      const desktopManifest = JSON.parse(desktopPackage);
      const desktopBuild = desktopManifest.build ?? {};
      if (desktopBuild.productName !== '用户操作模拟台' || desktopBuild.appId !== 'com.testassistant.desktop') errors.push('desktop/package.json: productName/appId naming compatibility contract changed');
      const extraResources = desktopBuild.extraResources;
      if (!Array.isArray(extraResources) || !extraResources.some((entry) => entry?.from === 'resources/browser' && entry?.to === 'browser')) {
        errors.push('desktop/package.json: build.extraResources must copy resources/browser to browser');
      }
      const buildFiles = Array.isArray(desktopBuild.files) ? desktopBuild.files : [];
      for (const required of ['updater/**/*.cjs', 'preload-updater.cjs']) {
        if (!buildFiles.includes(required)) errors.push(`desktop/package.json: build.files must include ${required}`);
      }
    } catch (error) {
      errors.push(`desktop/package.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  const updaterSources = listUpdaterSources(repo);
  if (!updaterSources.includes('preload-updater.cjs')) errors.push('desktop/preload-updater.cjs: missing updater preload source');
  if (!updaterSources.some((name) => name.startsWith('updater/'))) errors.push('desktop/updater: missing updater .cjs sources');
  const releaseVersion = checkReleaseVersions(repo);
  for (const error of releaseVersion.errors) errors.push(`release version: ${error}`);
  if (releaseVersion.version !== null) {
    try { extractChangelogSection(readSource(repo, 'CHANGELOG.md', errors)?.toString('utf8') ?? '', releaseVersion.version); } catch (error) { errors.push(`CHANGELOG.md: ${error instanceof Error ? error.message : String(error)}`); }
  }

  const launcher = readSource(repo, 'desktop/launcher/Program.cs', errors)?.toString('utf8');
  if (launcher !== undefined) {
    for (const token of ['Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);', '--no-sandbox', 'CanCreateFile', '用户操作模拟台-electron.exe']) {
      if (!launcher.includes(token)) errors.push(`desktop/launcher/Program.cs: missing ${token} (must clear inherited Electron mode and handle restricted sessions)`);
    }
  }

  const builder = readSource(repo, 'scripts/build-electron.ps1', errors)?.toString('utf8');
  if (builder !== undefined) {
    for (const token of ['"-Mode", "onedir"', 'UserOperationAssistantData', 'Program.cs', 'installer_wrapper.py', 'pyinstaller-wrapper', '[string]$BrowserDir', '$browserExeSha256', '[switch]$CleanRelease', 'TestAssistant-Setup-inner.exe', 'wrapper-assets', 'expected-version.txt', 'APP_VERSION_4', 'pack-portable.ps1', '-TopDirectory "test-assistant"', 'Get-Command makensis.exe']) {
      if (!builder.includes(token)) errors.push(`scripts/build-electron.ps1: missing ${token} (versions, clean release, browser, zip, NSIS, launcher or wrapper contract)`);
    }
    if (/TestAssistant-Setup-0\.\d+\.\d+/.test(builder)) errors.push('scripts/build-electron.ps1: hard-coded installer version remains');
  }

  const portablePack = readSource(repo, 'scripts/pack-portable.ps1', errors)?.toString('utf8');
  if (portablePack !== undefined) {
    for (const token of ['[string]$TopDirectory = "test-assistant"', 'CreateEntryFromFile', 'ZipArchiveMode]::Create']) {
      if (!portablePack.includes(token)) errors.push(`scripts/pack-portable.ps1: missing ${token} (single test-assistant/ top-level streaming zip)`);
    }
  }

  const nsis = readSource(repo, 'desktop/build/installer.nsi', errors)?.toString('utf8').replace(/\r\n/g, '\n');
  if (nsis !== undefined) {
    for (const token of ['!ifndef APP_VERSION\n', '!ifndef APP_VERSION_4\n', 'VIProductVersion "${APP_VERSION_4}"', '"FileVersion" "${APP_VERSION_4}"', '"ProductVersion" "${APP_VERSION}"', 'TestAssistant-Setup-${APP_VERSION}.exe']) {
      if (!nsis.includes(token)) errors.push(`desktop/build/installer.nsi: missing ${token} (versions must come from /D build arguments)`);
    }
    if (/^!define APP_VERSION /m.test(nsis) || /"0\.\d+\.\d+"/.test(nsis)) errors.push('desktop/build/installer.nsi: hard-coded version remains');
    for (const token of ['!define APP_NAME "用户操作模拟台"', '!define APP_EXE "用户操作模拟台.exe"', 'Uninstall\\UserOperationAssistant']) if (!nsis.includes(token)) errors.push(`desktop/build/installer.nsi: naming/identity contract changed (${token})`);
  }

  const browserLauncher = readSource(repo, 'packages/execution/browser-core/src/browser/launcher.ts', errors)?.toString('utf8');
  if (browserLauncher !== undefined) {
    for (const token of ['TEST_ASSISTANT_BUNDLED_BROWSER_ROOT', "source: 'bundled'"]) {
      if (!browserLauncher.includes(token)) errors.push(`packages/execution/browser-core/src/browser/launcher.ts: missing ${token} (Worker must prefer the bundled headless shell)`);
    }
  }

  const wrapper = readSource(repo, 'desktop/installer_wrapper.py', errors)?.toString('utf8');
  if (wrapper !== undefined) {
    for (const token of ['TestAssistant-Setup-inner.exe', 'expected-version.txt', 'env["TEMP"] = str(bundle)', 'env["TMP"] = str(bundle)']) {
      if (!wrapper.includes(token)) errors.push(`desktop/installer_wrapper.py: missing ${token} (stable inner name, expected version or writable TEMP)`);
    }
    if (/TestAssistant-Setup-\d+\.\d+\.\d+-inner\.exe/.test(wrapper)) errors.push('desktop/installer_wrapper.py: hard-coded inner version remains');
  }

  return { errors };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = verifyPackaging();
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`verify-packaging: ${error}`);
    process.exitCode = 1;
  } else {
    console.log('verify-packaging: ok');
  }
}
