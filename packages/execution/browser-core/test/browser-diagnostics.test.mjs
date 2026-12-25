import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { diagnoseChrome, findChrome, findHeadlessShell } from "../src/index.ts";

const ISOLATED_ENV = [
  "TEST_ASSISTANT_BUNDLED_BROWSER_ROOT",
  "TEST_ASSISTANT_CHROME_PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
  "LOCALAPPDATA",
  "HOME",
];

test("diagnoseChrome returns search details and agrees with findChrome", () => {
  const result = diagnoseChrome();
  assert.equal(typeof result.found, "boolean");
  assert.equal(typeof result.headless, "boolean");
  assert.ok(Array.isArray(result.checked));
  assert.ok(result.checked.length > 0);
  if (result.found) {
    assert.equal(typeof result.executable, "string");
    assert.ok(existsSync(result.executable));
    assert.equal(findChrome(), result.executable);
  } else {
    assert.equal(result.executable, null);
    assert.throws(() => findChrome(), /No Chrome\/Chromium executable found/);
  }
});

test("diagnoseChrome honors an explicit existing executable path", () => {
  const result = diagnoseChrome(process.execPath);
  assert.equal(result.found, true);
  assert.equal(result.executable, process.execPath);
  assert.equal(result.source, "explicit");
  assert.ok(result.checked.includes(process.execPath));
});

function isolatedEnv(t, overrides = {}) {
  const saved = new Map(ISOLATED_ENV.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of ISOLATED_ENV) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value;
  }
  const tmp = mkdtempSync(join(tmpdir(), "ta-bundled-browser-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

function fakeExecutable(file) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "stub");
  return file;
}

function fakeShell(root, revision = "chromium_headless_shell-1223") {
  return fakeExecutable(join(root, revision, "chrome-headless-shell-win64", "chrome-headless-shell.exe"));
}

test("headless runs prefer the bundled shell over manual env, installed shells and system browsers", (t) => {
  const tmp = isolatedEnv(t);
  const bundledRoot = join(tmp, "resources", "browser");
  const bundledExe = fakeShell(bundledRoot);
  const localRoot = join(tmp, "playwright-cache");
  const localExe = fakeShell(localRoot, "chromium_headless_shell-9999");
  const envExe = fakeExecutable(join(tmp, "manual", "chrome.exe"));
  const explicitExe = fakeExecutable(join(tmp, "explicit", "browser.exe"));
  process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = `  ${bundledRoot}  `;
  process.env.TEST_ASSISTANT_CHROME_PATH = envExe;
  process.env.PLAYWRIGHT_BROWSERS_PATH = localRoot;
  process.env.LOCALAPPDATA = join(tmp, "empty-local-app-data");

  const result = diagnoseChrome(undefined, { headless: true });
  assert.equal(result.found, true);
  assert.equal(result.headless, true);
  assert.equal(result.executable, bundledExe);
  assert.equal(result.source, "bundled");
  assert.equal(result.checked[0], bundledExe);
  assert.equal(findChrome(undefined, { headless: true }), bundledExe);
  assert.equal(findHeadlessShell(), bundledExe);
  assert.ok(existsSync(localExe), "sanity: competing local cache shell exists");
  assert.ok(existsSync(envExe));

  const explicit = diagnoseChrome(explicitExe, { headless: true });
  assert.equal(explicit.executable, explicitExe);
  assert.equal(explicit.source, "explicit");
});

test("headed runs never select the bundled headless-only shell", (t) => {
  const tmp = isolatedEnv(t);
  const bundledRoot = join(tmp, "resources", "browser");
  const bundledExe = fakeShell(bundledRoot);
  const envExe = fakeExecutable(join(tmp, "manual", "chrome.exe"));
  process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = bundledRoot;
  process.env.TEST_ASSISTANT_CHROME_PATH = envExe;
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(tmp, "empty-cache");

  const result = diagnoseChrome(undefined, { headless: false });
  assert.equal(result.found, true);
  assert.equal(result.headless, false);
  assert.equal(result.executable, envExe);
  assert.equal(result.source, "env");
  assert.ok(!result.checked.includes(bundledExe));

  delete process.env.TEST_ASSISTANT_CHROME_PATH;
  const fallback = diagnoseChrome(undefined, { headless: false });
  assert.notEqual(fallback.source, "bundled");
  assert.notEqual(fallback.executable, bundledExe);
  if (fallback.found) assert.ok(existsSync(fallback.executable));
});

test("missing bundled root falls back to manual env before installed and Playwright candidates", (t) => {
  const tmp = isolatedEnv(t);
  const missingBundled = join(tmp, "not-installed", "browser");
  const envExe = fakeExecutable(join(tmp, "manual", "chrome.exe"));
  const localRoot = join(tmp, "playwright-cache");
  const localExe = fakeShell(localRoot);
  process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = missingBundled;
  process.env.TEST_ASSISTANT_CHROME_PATH = envExe;
  process.env.PLAYWRIGHT_BROWSERS_PATH = localRoot;
  process.env.LOCALAPPDATA = join(tmp, "empty-local-app-data");

  const manual = diagnoseChrome(undefined, { headless: true });
  assert.equal(manual.source, "env");
  assert.equal(manual.executable, envExe);
  assert.ok(manual.checked.includes(missingBundled));
  assert.ok(!manual.checked.includes(localExe), "manual override is tried before other headless shells");

  delete process.env.TEST_ASSISTANT_CHROME_PATH;
  const installed = diagnoseChrome(undefined, { headless: true });
  assert.equal(installed.source, "headless-shell");
  assert.equal(installed.executable, localExe);
  assert.ok(installed.checked.indexOf(localExe) > installed.checked.indexOf(missingBundled));
  assert.equal(findChrome(undefined, { headless: true }), localExe);
  assert.equal(findHeadlessShell(), localExe);
});

test("invalid bundled directory falls through after recording the attempted root", (t) => {
  const tmp = isolatedEnv(t);
  const emptyRoot = join(tmp, "resources", "browser");
  mkdirSync(emptyRoot, { recursive: true });
  const envExe = fakeExecutable(join(tmp, "manual", "chrome.exe"));
  process.env.TEST_ASSISTANT_BUNDLED_BROWSER_ROOT = emptyRoot;
  process.env.TEST_ASSISTANT_CHROME_PATH = envExe;
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(tmp, "empty-cache");

  const result = diagnoseChrome(undefined, { headless: true });
  assert.equal(result.source, "env");
  assert.equal(result.executable, envExe);
  assert.ok(result.checked.includes(emptyRoot));
  assert.notEqual(findHeadlessShell(), emptyRoot);
});
