import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const require = createRequire(import.meta.url);
const mainPath = path.join(repo, "desktop", "main.cjs");

class FakeBackend extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdout.setEncoding = () => {};
    this.stderr.setEncoding = () => {};
    setImmediate(() => this.stdout.emit("data", "Operation MVP is running at http://127.0.0.1:51999\n"));
  }
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function runMainScenario(options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ta-main-nav-"));
  process.env.TEST_ASSISTANT_USER_DATA = tmp;
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", { value: path.join(tmp, "resources"), configurable: true, writable: true });
  fs.mkdirSync(path.join(tmp, "resources", "backend"), { recursive: true });
  if (!options.omitBackend) fs.writeFileSync(path.join(tmp, "resources", "backend", "test-assistant.exe"), "stub");
  if (options.withBundledBrowser) fs.mkdirSync(path.join(tmp, "resources", "browser"), { recursive: true });
  const spawnCalls = [];
  const dialogs = [];
  const app = new EventEmitter();
  app.isPackaged = true;
  app.getPath = (name) => path.join(tmp, name);
  app.setPath = () => {};
  app.requestSingleInstanceLock = () => true;
  app.whenReady = () => Promise.resolve();
  app.quit = () => { app.quitCalled = true; };
  app.getVersion = () => "0.1.0-test";
  let lastWindow = null;
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      lastWindow = this;
      this.title = "";
      this.loadedUrls = [];
      this.loadedBackend = false;
      this.attempts = 0;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.splash = null;
      this.splashSettled = false;
    }
    loadURL(url) {
      this.loadedUrls.push(url);
      if (url.startsWith("data:")) {
        const splash = deferred();
        this.splash = splash;
        this.splashDone = splash.promise.finally(() => { this.splashSettled = true; });
        this.splashDone.catch(() => {});
        setTimeout(() => {
          if (this.splashSettled) return;
          if (options.splashReject) {
            const abort = Object.assign(new Error("(-3) loading data splash"), { code: "ERR_ABORTED", errno: -3 });
            this.splashSettled = true; splash.reject(abort);
          } else {
            this.splashSettled = true; splash.resolve();
          }
        }, 80);
        return splash.promise;
      }
      if (url.startsWith("http://")) {
        this.attempts += 1;
        if (!this.splashSettled) {
          this.splashSettled = true;
          const abort = Object.assign(new Error("(-3) loading data splash"), { code: "ERR_ABORTED", errno: -3 });
          this.splash.reject(abort);
          return Promise.reject(abort);
        }
        if (options.backendRejectOnce && this.attempts === 1) {
          return Promise.reject(Object.assign(new Error("(-3) loading backend"), { code: "ERR_ABORTED", errno: -3 }));
        }
        this.loadedBackend = true;
        return Promise.resolve();
      }
      return Promise.resolve();
    }
    setTitle(value) { this.title = value; }
    show() { this.shown = true; }
    isDestroyed() { return false; }
  }
  const electronMock = {
    app, BrowserWindow, Menu: {}, dialog: { showErrorBox: (title, content) => dialogs.push({ title, content }), showMessageBox: async (options) => { dialogs.push({ title: options.title, content: options.detail }); return { response: 1 }; } },
    shell: { openExternal: () => {}, openPath: async () => "" }, session: { defaultSession: { setPermissionRequestHandler: () => {} } },
  };
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return electronMock;
    if (request === "node:child_process" || request === "child_process") {
      return {
        spawn: (command, args, options) => { spawnCalls.push({ command, args, options }); return new FakeBackend(); },
        spawnSync: () => ({ status: 0 }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(mainPath);
    delete require.cache[resolved];
    require(mainPath);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (dialogs.length || (lastWindow && lastWindow.title === "用户操作模拟台")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { tmp, dialogs, window: lastWindow, backendLog: path.join(tmp, "backend.log"), spawnCalls };
  } finally {
    Module._load = originalLoad;
    delete require.cache[require.resolve(mainPath)];
    delete process.env.TEST_ASSISTANT_USER_DATA;
    if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath); else delete process.resourcesPath;
  }
}

test("desktop startup waits for splash navigation before loading the backend URL", async () => {
  const result = await runMainScenario();
  try {
    assert.equal(result.dialogs.length, 0);
    assert.equal(result.window.title, "用户操作模拟台");
    assert.equal(result.window.loadedBackend, true);
    assert.match(result.window.loadedUrls[0], /^data:text\/html/);
    assert.match(result.window.loadedUrls[result.window.loadedUrls.length - 1], /^http:\/\/127\.0\.0\.1:51999$/);
    const log = fs.readFileSync(result.backendLog, "utf8");
    assert.match(log, /userData: /);
    assert.match(log, /starting backend: /);
  } finally { fs.rmSync(result.tmp, { recursive: true, force: true }); }
});

test("desktop startup tolerates an aborted splash load and retries an aborted backend navigation once", async () => {
  const result = await runMainScenario({ splashReject: true, backendRejectOnce: true });
  try {
    assert.equal(result.dialogs.length, 0);
    assert.equal(result.window.title, "用户操作模拟台");
    assert.equal(result.window.loadedBackend, true);
    assert.equal(result.window.attempts, 2);
    assert.match(fs.readFileSync(result.backendLog, "utf8"), /backend navigation aborted; retrying once/);
  } finally { fs.rmSync(result.tmp, { recursive: true, force: true }); }
});


test("startup failure dialog exposes the log path and preserves startup diagnostics", async () => {
  const result = await runMainScenario({ omitBackend: true });
  try {
    assert.ok(result.dialogs.length >= 1);
    const dialogText = result.dialogs[0].content;
    assert.match(dialogText, /找不到内置后端程序/);
    assert.match(dialogText, /日志文件：/);
    assert.ok(fs.existsSync(result.backendLog));
    const log = fs.readFileSync(result.backendLog, "utf8");
    assert.match(log, /desktop session start/);
    assert.match(log, /startup failed:/);
  } finally { fs.rmSync(result.tmp, { recursive: true, force: true }); }
});
test("desktop injects the packaged bundled browser root into the backend env and logs it", async () => {
  const originalBundledRoot = process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT;
  process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = path.join("inherited", "untrusted-browser-root");
  let result = null;
  try {
    result = await runMainScenario({ withBundledBrowser: true });
    assert.equal(result.dialogs.length, 0);
    assert.equal(result.window.title, "用户操作模拟台");
    assert.equal(result.spawnCalls.length, 1);
    const expectedRoot = path.join(result.tmp, "resources", "browser");
    const call = result.spawnCalls[0];
    assert.equal(call.command, path.join(result.tmp, "resources", "backend", "test-assistant.exe"));
    assert.equal(call.options.cwd, result.tmp);
    assert.equal(call.options.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT, expectedRoot);
    assert.notEqual(call.options.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT, process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT);
    assert.equal(call.options.env.TEST_ASSISTANT_HOME, result.tmp);
    const log = fs.readFileSync(result.backendLog, "utf8");
    assert.ok(log.includes("bundled browser root=" + expectedRoot + " exists=true"));
  } finally {
    if (originalBundledRoot === undefined) delete process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT;
    else process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = originalBundledRoot;
    if (result) fs.rmSync(result.tmp, { recursive: true, force: true });
  }
});

