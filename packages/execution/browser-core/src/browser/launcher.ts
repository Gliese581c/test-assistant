/**
 * Trimmed Chromium launcher adapted from brower-use/src/browser/launcher.ts.
 *
 * Kept: executable discovery, isolated/temporary profiles, sandbox fallback and clean shutdown.
 * Removed: browser-use profile class, extension/channel/video/HAR options and DSH-specific names.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export type ChromiumSandboxMode = 'auto' | 'on' | 'off';

export interface LaunchOptions {
  headless?: boolean;
  executablePath?: string;
  userDataDir?: string;
  /** Copy the selected profile into a fresh temp dir before launching. */
  isolateUserDataDir?: boolean;
  profileDirectory?: string;
  chromiumSandbox?: ChromiumSandboxMode;
  startTimeoutMs?: number;
  args?: string[];
  onStderr?: (line: string) => void;
}

export interface LaunchedBrowser {
  process: ChildProcess | null;
  wsUrl: string;
  port: number;
  executable: string;
  sandbox: boolean;
  userDataDir: string;
  temporaryProfile: boolean;
  kill: () => Promise<void>;
}

const WINDOWS_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

const UNIX_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function versionSuffix(name: string): number {
  const match = /-(\d+)$/.exec(name);
  return match?.[1] === undefined ? 0 : Number(match[1]);
}

const HEADLESS_SHELL_PATHS = [
  ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
  ['chrome-headless-shell-win32', 'chrome-headless-shell.exe'],
  ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
  ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
  ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
] as const;

/** Packaged desktop passes this private root so the bundled shell wins over machine-installed browsers. */
function bundledBrowserRoot(): string | undefined {
  const trimmed = process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

function headlessShellCandidatesForRoot(root: string): string[] {
  if (!existsSync(root)) return [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const versions = entries.filter((name) => /^chromium_headless_shell-\d+$/.test(name)).sort((left, right) => versionSuffix(right) - versionSuffix(left));
  const candidates: string[] = [];
  for (const entry of versions) {
    for (const relative of HEADLESS_SHELL_PATHS) candidates.push(join(root, entry, ...relative));
  }
  return candidates;
}

function installedHeadlessShellRoots(): string[] {
  const roots: string[] = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) roots.push(join(localAppData, 'ms-playwright'));
  const home = process.env.HOME;
  if (home) roots.push(join(home, '.cache', 'ms-playwright'));
  return roots;
}

/** Locate the bundled chrome-headless-shell when configured, otherwise an installed Playwright cache copy. */
export function findHeadlessShell(): string | null {
  const bundledRoot = bundledBrowserRoot();
  const candidates = [
    ...(bundledRoot === undefined ? [] : headlessShellCandidatesForRoot(bundledRoot)),
    ...installedHeadlessShellRoots().flatMap(headlessShellCandidatesForRoot),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface BrowserDiagnosis {
  found: boolean;
  executable: string | null;
  checked: string[];
  headless: boolean;
  source?: 'explicit' | 'bundled' | 'env' | 'headless-shell' | 'system' | 'playwright';
}

/** Find a browser; headless runs prefer the packaged shell, then env override, installed shells, system Chrome/Edge and Playwright Chromium. */
export function diagnoseChrome(executablePath?: string, options: { headless?: boolean } = {}): BrowserDiagnosis {
  const headless = options.headless !== false;
  const checked: string[] = [];
  if (executablePath !== undefined && executablePath !== '') {
    checked.push(executablePath);
    if (existsSync(executablePath)) return { found: true, executable: executablePath, checked, headless, source: 'explicit' };
  }
  const bundledRoot = bundledBrowserRoot();
  if (headless && bundledRoot !== undefined) {
    const bundledCandidates = headlessShellCandidatesForRoot(bundledRoot);
    checked.push(...(bundledCandidates.length > 0 ? bundledCandidates : [bundledRoot]));
    const bundled = bundledCandidates.find((candidate) => existsSync(candidate));
    if (bundled !== undefined) return { found: true, executable: bundled, checked, headless, source: 'bundled' };
  }
  const envPath = process.env.TEST_ASSISTANT_CHROME_PATH;
  if (envPath !== undefined && envPath !== '') {
    checked.push(envPath);
    if (existsSync(envPath)) return { found: true, executable: envPath, checked, headless, source: 'env' };
  }
  if (headless) {
    const shells = installedHeadlessShellRoots().flatMap(headlessShellCandidatesForRoot);
    checked.push(...shells);
    const shell = shells.find((candidate) => existsSync(candidate));
    if (shell !== undefined) return { found: true, executable: shell, checked, headless, source: 'headless-shell' };
  }
  const systemCandidates = [...WINDOWS_CANDIDATES, ...UNIX_CANDIDATES];
  checked.push(...systemCandidates);
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return { found: true, executable: candidate, checked, headless, source: 'system' };
  }
  const local = process.env.LOCALAPPDATA;
  if (local !== undefined && local !== '') {
    for (const entry of ['chromium-1228', 'chromium-1223']) {
      const candidate = join(local, 'ms-playwright', entry, 'chrome-win64', 'chrome.exe');
      checked.push(candidate);
      if (existsSync(candidate)) return { found: true, executable: candidate, checked, headless, source: 'playwright' };
    }
  }
  return { found: false, executable: null, checked, headless };
}

/** Locate a Chromium executable: explicit path, bundled headless shell (headless only), env override, other headless shells, system Chrome/Edge, then Playwright Chromium cache. */
export function findChrome(executablePath?: string, options: { headless?: boolean } = {}): string {
  const result = diagnoseChrome(executablePath, options);
  if (result.executable !== null) return result.executable;
  throw new Error('No Chrome/Chromium executable found; set executablePath or TEST_ASSISTANT_CHROME_PATH');
}

const TRANSIENT_PROFILE_ENTRY = [/^Singleton/i, /\.lock$/i, /-journal$/i, /^LOCK$/i, /^LOCKFILE$/i];

function isTransientProfileEntry(path: string): boolean {
  return TRANSIENT_PROFILE_ENTRY.some((pattern) => pattern.test(basename(path)));
}

/** Copy one Chrome profile into a fresh temporary user-data-dir (upstream browser-use isolation). */
export function copyProfileForIsolation(userDataDir: string, profileDirectory: string): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'test-assistant-chrome-'));
  const sourceProfile = join(userDataDir, profileDirectory);
  const targetProfile = join(tempDir, profileDirectory);
  try {
    mkdirSync(targetProfile, { recursive: true });
    if (existsSync(sourceProfile)) {
      cpSync(sourceProfile, targetProfile, { recursive: true, force: true, filter: (path) => !isTransientProfileEntry(path) });
      const localState = join(userDataDir, 'Local State');
      if (existsSync(localState)) cpSync(localState, join(tempDir, 'Local State'));
    }
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error('Unable to copy Chrome profile "' + profileDirectory + '" from ' + userDataDir + ': ' + detail);
  }
  return tempDir;
}

/** Persistent profiles currently launched by this process, so two sessions never share one profile. */
const activePersistentDirs = new Set<string>();

function persistentDirKey(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

export async function launchBrowser(options: LaunchOptions = {}): Promise<LaunchedBrowser> {
  const headless = options.headless === true;
  const executable = findChrome(options.executablePath, { headless });
  const mode = options.chromiumSandbox ?? 'auto';
  const attempts = mode === 'on' ? [true] : mode === 'off' ? [false] : [true, false];
  const plan = planProfile(options);
  const lockKey = plan.temporary ? '' : persistentDirKey(plan.userDataDir);
  if (lockKey !== '' && activePersistentDirs.has(lockKey)) {
    throw new Error('Chrome profile "' + plan.userDataDir + '" is already in use by another browser session in this process');
  }
  if (lockKey !== '') activePersistentDirs.add(lockKey);
  const releaseLock = (): void => {
    if (lockKey !== '') activePersistentDirs.delete(lockKey);
  };
  const errors: string[] = [];
  try {
    for (const sandbox of attempts) {
      try {
        return await launchOnce(executable, headless, sandbox, options, plan, releaseLock);
      } catch (error) {
        errors.push('sandbox=' + String(sandbox) + ': ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    throw new Error('failed to launch browser: ' + errors.join(' | '));
  } catch (error) {
    releaseLock();
    if (plan.temporary) rmSync(plan.userDataDir, { recursive: true, force: true });
    throw error;
  }
}

interface ProfilePlan {
  userDataDir: string;
  temporary: boolean;
}

function planProfile(options: LaunchOptions): ProfilePlan {
  const configuredDir = options.userDataDir ?? '';
  const profileDirectory = options.profileDirectory ?? 'Default';
  if (options.isolateUserDataDir === true && configuredDir !== '') {
    return { userDataDir: copyProfileForIsolation(configuredDir, profileDirectory), temporary: true };
  }
  if (configuredDir !== '') return { userDataDir: configuredDir, temporary: false };
  return { userDataDir: mkdtempSync(join(tmpdir(), 'test-assistant-chrome-')), temporary: true };
}

async function launchOnce(
  executable: string,
  headless: boolean,
  sandbox: boolean,
  options: LaunchOptions,
  plan: ProfilePlan,
  releaseLock: () => void,
): Promise<LaunchedBrowser> {
  const userDataDir = plan.userDataDir;
  const temporaryProfile = plan.temporary;
  const devToolsPortFile = join(userDataDir, 'DevToolsActivePort');
  let staleDevToolsPort: string | null = null;
  try {
    staleDevToolsPort = readFileSync(devToolsPortFile, 'utf8');
  } catch {
    // Fresh profile: Chrome has not written DevToolsActivePort yet.
  }
  const args = [
    '--remote-debugging-port=0',
    '--user-data-dir=' + userDataDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--disable-features=Translate,BackForwardCache,AcceptCHFrame',
    ...(headless ? ['--headless'] : []),
    ...(sandbox ? [] : ['--no-sandbox']),
    ...(options.args ?? []),
    'about:blank',
  ];
  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: headless });
  child.once('exit', releaseLock);
  let stderrTail = '';
  const startTimer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // Process may already have exited.
    }
  }, options.startTimeoutMs ?? 30000);

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, url?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      if (error !== null) reject(error);
      else resolve(url ?? '');
    };
    child.stdout?.on('data', () => {
      // Chrome writes little to stdout; draining prevents pipe backpressure.
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-4000);
      for (const line of text.split(/\r?\n/)) {
        if (line.length === 0) continue;
        options.onStderr?.(line);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(line);
        if (match?.[1] !== undefined) finish(null, match[1]);
      }
    });
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => {
      const profileInUse = code === 21 || /ProcessSingleton|SingletonLock|profile.*already in use/i.test(stderrTail);
      const detail = stderrTail.trim();
      finish(new Error(
        profileInUse
          ? 'Chrome profile "' + userDataDir + '" is already in use by another Chrome process'
          : 'browser exited before DevTools was ready (code ' + String(code) + '): ' + stderrTail.slice(-800),
      ));
    });
    const poll = setInterval(() => {
      if (!existsSync(devToolsPortFile)) return;
      try {
        const content = readFileSync(devToolsPortFile, 'utf8');
        if (content === staleDevToolsPort) return;
        const [port, path] = content.split('\n');
        if (port !== undefined && port !== '' && path !== undefined && path !== '') {
          clearInterval(poll);
          const trimmed = path.trim();
          const wsPath = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
          finish(null, 'ws://127.0.0.1:' + port.trim() + wsPath);
        }
      } catch {
        // File may be mid-write; next poll retries.
      }
    }, 50);
    poll.unref?.();
    child.once('exit', () => clearInterval(poll));
  });
  const parsed = new URL(wsUrl.replace('ws://', 'http://'));
  const port = Number(parsed.port);
  const close = async (): Promise<void> => {
    try {
      child.kill();
    } catch {
      // Ignore already-exited child.
    }
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already-exited child.
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (temporaryProfile) {
      for (let attempt = 0; attempt < 10 && existsSync(userDataDir); attempt += 1) {
        try {
          rmSync(userDataDir, { recursive: true, force: true });
        } catch {
          // Windows may hold profile files briefly after exit; retry.
        }
        if (!existsSync(userDataDir)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    releaseLock();
  };
  return { process: child, wsUrl, port, executable, sandbox, userDataDir, temporaryProfile, kill: close };
}
