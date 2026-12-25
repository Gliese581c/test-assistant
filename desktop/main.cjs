const { app, BrowserWindow, Menu, dialog, shell, session, ipcMain } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { UpdateManager } = require('./updater/update-manager.cjs');
const UPDATER_CHANNELS = require('./updater/channels.cjs');
const { isTrustedUpdaterSender } = require('./updater/ipc-security.cjs');

const isWindows = process.platform === 'win32';
const os = require('node:os');

function probeDirectory(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe-' + process.pid);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

let userDataProbe = [];

function resolveUserData() {
  const forced = (process.env.TEST_ASSISTANT_USER_DATA || '').trim();
  if (forced) {
    const dir = path.resolve(forced);
    fs.mkdirSync(dir, { recursive: true });
    userDataProbe.push({ path: dir, ok: true, source: 'TEST_ASSISTANT_USER_DATA' });
    return dir;
  }
  const candidates = [
    path.join(app.getPath('appData'), 'UserOperationAssistant'),
    path.join(path.dirname(process.execPath), 'UserOperationAssistantData'),
  ];
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'UserOperationAssistant'));
  candidates.push(path.join(os.tmpdir(), 'UserOperationAssistant'));
  for (const dir of candidates) {
    const ok = probeDirectory(dir);
    userDataProbe.push({ path: dir, ok });
    if (ok) return dir;
  }
  throw new Error('无法创建可写的应用数据目录：' + candidates.join('；'));
}

function bundledBrowserRoot() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'browser')
    : path.join(__dirname, 'resources', 'browser');
}

// A restricted launcher token may be able to read but not create files in AppData; fall back next to the exe.
const userData = resolveUserData();
app.setPath('userData', userData);
const dataDir = path.join(userData, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const tempDir = path.join(userData, 'temp');
fs.mkdirSync(tempDir, { recursive: true });
const logPath = path.join(userData, 'backend.log');
const accountsPath = path.join(dataDir, 'accounts.local.tsv');
const configPath = path.join(userData, 'config.local.json');
logSessionHeader();

let mainWindow = null;
let backend = null;
let backendUrl = '';
let splashLoad = Promise.resolve();
let quitting = false;
let updater = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  log('single-instance lock unavailable (another instance or restricted data directory); exiting');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function rotateLogIfNeeded() {
  try {
    if (fs.statSync(logPath).size > 5 * 1024 * 1024) {
      try { fs.rmSync(logPath + '.1', { force: true }); } catch {}
      fs.renameSync(logPath, logPath + '.1');
    }
  } catch {}
}

function log(message) {
  try { fs.appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + String(message) + '\n'); } catch {}
}

function logSessionHeader() {
  rotateLogIfNeeded();
  log('===== desktop session start =====');
  log('userData: ' + userData);
  try { log('userDataProbe: ' + JSON.stringify(userDataProbe)); } catch {}
  try {
    log('versions: app=' + app.getVersion() + ' electron=' + String(process.versions.electron) + ' chrome=' + String(process.versions.chrome) + ' node=' + String(process.versions.node));
  } catch (error) { log('version probe failed: ' + String(error)); }
  log('runtime: platform=' + process.platform + ' arch=' + process.arch + ' packaged=' + String(app.isPackaged) + ' exec=' + process.execPath + ' resources=' + String(process.resourcesPath || ''));
  for (const key of ['TEST_ASSISTANT_HOME', 'TEST_ASSISTANT_USER_DATA', 'TEST_ASSISTANT_CHROME_PATH', 'ELECTRON_RUN_AS_NODE', 'TEST_ASSISTANT_LAUNCHER_LOG', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'TEMP', 'TMP']) {
    log('env ' + key + '=' + (process.env[key] || ''));
  }
}

function copySeedIfMissing(name, target) {
  const seedRoot = app.isPackaged ? path.join(process.resourcesPath, 'seed') : path.join(__dirname, 'resources', 'seed');
  const source = path.join(seedRoot, name);
  try {
    if (!fs.existsSync(target) && fs.existsSync(source)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      log('seeded ' + name + ' -> ' + target);
    }
  } catch (error) {
    log('seed copy failed for ' + name + ': ' + String(error));
  }
}

function broadcastUpdaterState(state) {
  if (!mainWindow || (typeof mainWindow.isDestroyed === 'function' && mainWindow.isDestroyed())) return;
  const contents = mainWindow.webContents;
  if (!contents || typeof contents.send !== 'function') return;
  try { contents.send(UPDATER_CHANNELS.STATE, state); } catch (error) { log('updater state broadcast failed: ' + String(error && error.message || error)); }
}

function setupUpdater() {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || updater !== null) return;
  try {
    updater = new UpdateManager({
      currentVersion: app.getVersion(),
      userData,
      relaunchTemp: tempDir,
      getBackendBaseUrl: () => backendUrl,
      log: (message) => log('[updater] ' + String(message)),
      onState: broadcastUpdaterState,
      exitApp: () => app.quit(),
    });
    const authorize = (event) => {
      if (!isTrustedUpdaterSender(event, mainWindow, backendUrl)) throw new Error('updater access denied');
    };
    ipcMain.handle(UPDATER_CHANNELS.GET_STATE, async (event) => { authorize(event); return await updater.getState(); });
    ipcMain.handle(UPDATER_CHANNELS.CHECK, async (event) => { authorize(event); return await updater.check(); });
    ipcMain.handle(UPDATER_CHANNELS.START_DOWNLOAD, async (event) => { authorize(event); return await updater.startDownload(); });
    ipcMain.handle(UPDATER_CHANNELS.CANCEL_DOWNLOAD, async (event) => { authorize(event); return await updater.cancelDownload(); });
    ipcMain.handle(UPDATER_CHANNELS.INSTALL, async (event, confirmed) => {
      authorize(event);
      if (confirmed !== undefined && typeof confirmed !== 'boolean') return { ok: false, code: 'INVALID_ARGUMENT', message: '无效的安装请求' };
      return await updater.install(confirmed);
    });
  } catch (error) {
    updater = null;
    log('updater init failed: ' + String(error && error.message || error));
  }
}

function stopBackend() {
  const child = backend;
  backend = null;
  if (!child || !child.pid) return;
  try {
    if (isWindows) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    } else {
      child.kill('SIGTERM');
    }
  } catch (error) {
    log('stopBackend failed: ' + String(error));
  }
}

function splashHtml() {
  let mark = '<div class="mark">操</div>';
  try {
    const iconFile = path.join(__dirname, 'build', 'icon.png');
    if (fs.existsSync(iconFile)) mark = '<img class="mark" alt="" src="data:image/png;base64,' + fs.readFileSync(iconFile).toString('base64') + '">';
  } catch (error) {
    log('splash icon unavailable: ' + String(error));
  }
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>'
    + 'html,body{margin:0;height:100%;font-family:"Microsoft YaHei UI","Segoe UI",sans-serif;background:#e9eef7;color:#172033;display:grid;place-items:center}'
    + '.box{width:520px;padding:36px 40px;background:#fff;border:1px solid #dfe8f4;border-radius:22px;box-shadow:0 20px 60px rgba(30,60,110,.12);text-align:center}'
    + '.mark{width:56px;height:56px;border-radius:15px;background:#0a73f0;color:#fff;display:grid;place-items:center;font-size:25px;font-weight:700;margin:0 auto 16px;box-shadow:0 12px 28px rgba(7,78,207,.26)}'
    + 'img.mark{display:block;background:transparent;color:transparent;object-fit:contain}'
    + 'h1{font-size:20px;margin:0 0 8px}p{font-size:13px;line-height:1.7;color:#526176;margin:0}.dots{letter-spacing:3px;color:#0a73f0;margin-top:14px;font-size:12px}'
    + '</style></head><body><div class="box">' + mark + '<h1>用户操作模拟台</h1><p>正在启动本地服务与浏览器执行器，请稍候…</p><div class="dots">只读模拟 · 本机运行</div></div></body></html>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 1000,
    minWidth: 1100,
    minHeight: 720,
    show: false,
    title: '用户操作模拟台',
    backgroundColor: '#e9eef7',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, preload: path.join(__dirname, 'preload-updater.cjs') },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (backendUrl && url.startsWith(backendUrl)) {
      mainWindow.loadURL(url);
    } else if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (backendUrl && !url.startsWith(backendUrl)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) log('did-fail-load code=' + String(errorCode) + ' ' + String(errorDescription) + ' url=' + String(validatedURL));
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => { log('render-process-gone: ' + JSON.stringify(details)); });
  mainWindow.webContents.on('unresponsive', () => log('renderer unresponsive'));
  splashLoad = mainWindow.loadURL(splashHtml()).then(() => { log('splash loaded'); }).catch((error) => {
    const code = error && (error.errno !== undefined ? error.errno : error.code);
    if (code !== -3 && code !== 'ERR_ABORTED') log('splash load failed: ' + String(error && error.message ? error.message : error));
  });
}

function startBackend() {
  return new Promise((resolve, reject) => {
    const backendExe = app.isPackaged
      ? path.join(process.resourcesPath, 'backend', 'test-assistant.exe')
      : path.join(__dirname, '..', 'dist', 'test-assistant.exe');
    if (!fs.existsSync(backendExe)) {
      reject(new Error('找不到内置后端程序：' + backendExe));
      return;
    }
    copySeedIfMissing('accounts.local.tsv', accountsPath);
    copySeedIfMissing('config.local.json', configPath);
    copySeedIfMissing('runtime.local.json', path.join(dataDir, 'runtime.local.json'));
    log('userData: ' + userData);
    const browserRoot = bundledBrowserRoot();
    log('bundled browser root=' + browserRoot + ' exists=' + String(fs.existsSync(browserRoot)));
    const args = ['--port', '0', '--data-dir', dataDir, '--accounts', accountsPath, '--host', '127.0.0.1'];
    log('starting backend: ' + backendExe + ' args=' + args.join(' '));
    log('backend cwd=' + userData + ' temp=' + tempDir + ' accountsExists=' + fs.existsSync(accountsPath) + ' configExists=' + fs.existsSync(configPath));
    const env = { ...process.env, TEMP: tempDir, TMP: tempDir, TEST_ASSISTANT_HOME: userData, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', TEST_ASSISTANT_BUNDLED_BROWSER_ROOT: browserRoot };
    // Keep configured login selectors/dwell/target defaults unless explicitly overridden by user env.
    backend = spawn(backendExe, args, { cwd: userData, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    let tail = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      log('backend startup timeout after 45s; stderr tail: ' + tail.slice(-1500));
      reject(new Error('本地后端启动超时（45 秒）。\n日志：' + logPath + '\n' + tail.slice(-1500)));
    }, 45000);
    backend.stdout.setEncoding('utf8');
    backend.stderr.setEncoding('utf8');
    backend.stdout.on('data', (chunk) => {
      log('stdout: ' + chunk.trim());
      const match = chunk.match(/https?:\/\/127\.0\.0\.1:\d+/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        backendUrl = match[0];
        log('backend ready: ' + backendUrl + ' pid=' + String(backend && backend.pid));
        resolve(backendUrl);
      }
    });
    backend.stderr.on('data', (chunk) => {
      tail = (tail + chunk).slice(-4000);
      log('stderr: ' + chunk.trim());
    });
    backend.on('error', (error) => {
      log('backend spawn error: ' + String(error));
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
    backend.on('exit', (code, signal) => {
      log('backend exited code=' + code + ' signal=' + signal);
      backend = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('本地后端启动失败（exit=' + code + '）。\n' + tail + '\n日志：' + logPath));
      } else if (!quitting) {
        log('backend exited unexpectedly code=' + String(code) + ' signal=' + String(signal));
        dialog.showErrorBox('用户操作模拟台', '本地后端已退出，程序将关闭。\n日志：' + logPath);
        app.quit();
      }
    });
  });
}

async function loadBackendURL(url) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await mainWindow.loadURL(url);
      log('workbench loaded: ' + url);
      return;
    } catch (error) {
      lastError = error;
      const code = error && (error.errno !== undefined ? error.errno : error.code);
      if (attempt === 1 && mainWindow && !mainWindow.isDestroyed() && (code === -3 || code === 'ERR_ABORTED')) {
        log('backend navigation aborted; retrying once');
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function showStartupFailure(error) {
  const message = String(error && error.message ? error.message : error);
  const stack = String(error && error.stack ? error.stack : message);
  log('startup failed: ' + stack);
  let tail = '';
  try { tail = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-16).join('\n'); } catch {}
  const detail = ['错误：' + message, '', '日志文件：' + logPath, '数据目录：' + userData, ...(tail ? ['', '日志末尾：', tail.slice(-1600)] : [])].join('\n');
  try {
    const result = await dialog.showMessageBox({
      type: 'error', title: '用户操作模拟台启动失败', message: '用户操作模拟台启动失败', detail,
      buttons: ['打开日志目录', '确定'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (result.response === 0) {
      try { await shell.openPath(userData); } catch {}
    }
  } catch (dialogError) {
    log('failed to show startup error dialog: ' + String(dialogError));
    try { dialog.showErrorBox('用户操作模拟台启动失败', message + '\n\n日志文件：' + logPath); } catch {}
  }
}

app.whenReady().then(async () => {
  try {
    log('app ready; creating window');
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    createWindow();
    setupUpdater();
    const url = await startBackend();
    if (mainWindow && !mainWindow.isDestroyed()) {
      // Let the splash navigation settle before replacing it; concurrent loadURL calls abort with ERR_ABORTED.
      await Promise.race([splashLoad, new Promise((resolve) => setTimeout(resolve, 2000))]);
      if (mainWindow && !mainWindow.isDestroyed()) {
        await loadBackendURL(url);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setTitle('用户操作模拟台');
          if (updater) updater.startAutoCheck();
        }
      }
    }
  } catch (error) {
    await showStartupFailure(error);
    app.quit();
  }
});

app.on('window-all-closed', () => { app.quit(); });
app.on('before-quit', () => { log('app before-quit'); quitting = true; if (updater) updater.dispose(); stopBackend(); });
app.on('will-quit', () => { stopping = true; });
