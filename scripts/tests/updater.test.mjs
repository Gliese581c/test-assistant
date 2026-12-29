import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
const updaterDir = path.join(repo, 'desktop', 'updater');
const { parseStableTag, parseStableVersion, compareVersions, isNewerVersion } = require(path.join(updaterDir, 'semver.cjs'));
const release = require(path.join(updaterDir, 'release.cjs'));
const { createTransport } = require(path.join(updaterDir, 'transport.cjs'));
const { probeBackendReadiness } = require(path.join(updaterDir, 'readiness.cjs'));
const { UpdateManager, sha256Matches } = require(path.join(updaterDir, 'update-manager.cjs'));
const { isTrustedUpdaterSender } = require(path.join(updaterDir, 'ipc-security.cjs'));
const CHANNELS = require(path.join(updaterDir, 'channels.cjs'));

const GOOD_ASSET = Buffer.from('MZ' + '0123456789abcdef'.repeat(16), 'utf8');
const GOOD_SHA = crypto.createHash('sha256').update(GOOD_ASSET).digest('hex');
const INSTALLER_ID = 1001;
const CHECKSUM_ID = 1002;
const STATE_FIELDS = ['phase', 'currentVersion', 'latestVersion', 'releaseTitle', 'releaseNotes', 'publishedAt', 'assetName', 'size', 'progress', 'checkedAt', 'error', 'installBlockedReason'].sort();

function makeRelease(version = '0.2.0', options = {}) {
  const asset = options.asset ?? GOOD_ASSET;
  const assetName = options.assetName ?? ('TestAssistant-Setup-' + version + '.exe');
  const assets = options.assets ?? [
    { id: INSTALLER_ID, name: assetName, size: options.size ?? asset.length, state: 'uploaded' },
    { id: CHECKSUM_ID, name: 'SHA256SUMS.txt', size: options.checksumSize ?? 120, state: 'uploaded' },
  ];
  return {
    tag_name: options.tag ?? ('v' + version),
    name: options.name ?? ('Release ' + version),
    body: options.body ?? ('Notes for ' + version),
    published_at: options.publishedAt ?? '2026-12-25T01:00:00Z',
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? false,
    assets,
  };
}

function makeChecksum(assetName, digest = GOOD_SHA, extra = '') {
  return Buffer.from(digest + '  ' + assetName + '\n' + extra, 'utf8');
}

class FakeTransport {
  constructor() {
    this.calls = [];
    this.releaseStatus = 200;
    this.checksumStatus = 200;
    this.releaseError = null;
    this.checksumError = null;
    this.downloadError = null;
    this.downloadStatus = 200;
    this.downloadHandler = null;
    this.ignoreRange = false;
    this.chunkDelayMs = 1;
    this.chunkSize = 9;
    this.asset = Buffer.from(GOOD_ASSET);
    this.configureAvailable();
  }

  configureAvailable(version = '0.2.0', options = {}) {
    this.releaseStatus = 200;
    this.checksumStatus = 200;
    this.releaseError = null;
    this.checksumError = null;
    this.downloadStatus = 200;
    this.releaseObject = options.release ?? makeRelease(version, options);
    this.releaseBuf = Buffer.from(JSON.stringify(this.releaseObject), 'utf8');
    this.checksumText = options.checksumText ?? makeChecksum(this.releaseObject.assets[0].name, GOOD_SHA);
    this.checksumBuf = Buffer.from(this.checksumText, 'utf8');
    this.asset = Buffer.from(GOOD_ASSET);
  }

  configureStatus(status) {
    this.releaseStatus = status;
    return this;
  }

  async fetchBuffer(url, options = {}) {
    this.calls.push({ kind: 'fetch', url, headers: { ...(options.headers ?? {}) }, options });
    if (url === release.RELEASE_API_URL) {
      if (this.releaseError !== null) throw this.releaseError;
      return { statusCode: this.releaseStatus, headers: {}, bytes: this.releaseBuf.length, body: this.releaseStatus === 200 ? this.releaseBuf : Buffer.alloc(0) };
    }
    if (url === release.assetDownloadUrl(CHECKSUM_ID)) {
      if (this.checksumError !== null) throw this.checksumError;
      return { statusCode: this.checksumStatus, headers: {}, bytes: this.checksumBuf.length, body: this.checksumStatus === 200 ? this.checksumBuf : Buffer.alloc(0) };
    }
    throw new Error('Unexpected fetch URL in fake transport: ' + url);
  }

  async sendChunks(buffer, options, statusCode = 200, headers = {}) {
    await options.onResponse?.({ statusCode, headers });
    let bytes = 0;
    for (let offset = 0; offset < buffer.length; offset += this.chunkSize) {
      if (options.signal && options.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const chunk = buffer.subarray(offset, Math.min(buffer.length, offset + this.chunkSize));
      await options.onChunk?.(chunk);
      bytes += chunk.length;
      if (this.chunkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.chunkDelayMs));
    }
    return { statusCode, headers, bytes };
  }

  async download(url, options = {}) {
    this.calls.push({ kind: 'download', url, headers: { ...(options.headers ?? {}) }, options });
    if (url !== release.assetDownloadUrl(INSTALLER_ID)) throw new Error('Unexpected download URL in fake transport: ' + url);
    if (this.downloadHandler !== null) return await this.downloadHandler(options);
    if (this.downloadError !== null) throw this.downloadError;
    if (this.downloadStatus !== 200) return { statusCode: this.downloadStatus, headers: {}, bytes: 0 };
    const rangeStart = Number.isInteger(options.rangeStart) ? options.rangeStart : 0;
    if (rangeStart > 0 && options.headers && options.headers.Range === 'bytes=' + String(rangeStart) + '-') {
      if (this.ignoreRange) return await this.sendChunks(this.asset, options, 200, {});
      const headers = { 'content-range': 'bytes ' + String(rangeStart) + '-' + String(this.asset.length - 1) + '/' + String(this.asset.length) };
      return await this.sendChunks(this.asset.subarray(rangeStart), options, 206, headers);
    }
    return await this.sendChunks(this.asset, options, 200, {});
  }
}

function makeSpawnController() {
  const calls = [];
  const children = [];
  let behavior = 'spawn';
  function spawn(command, args, options) {
    calls.push({ command, args, options });
    if (behavior === 'throw') throw Object.assign(new Error('spawn denied'), { code: 'EACCES' });
    const child = new EventEmitter();
    child.pid = 9911;
    child.unrefCalled = false;
    child.unref = () => { child.unrefCalled = true; };
    children.push(child);
    setImmediate(() => {
      if (behavior === 'error') child.emit('error', Object.assign(new Error('helper missing'), { code: 'ENOENT' }));
      else child.emit('spawn');
    });
    return child;
  }
  return { spawn, calls, children, setBehavior(value) { behavior = value; } };
}

function makeHarness(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-updater-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const transport = options.transport ?? new FakeTransport();
  const states = [];
  const exits = [];
  const spawn = options.spawnController ?? makeSpawnController();
  const readiness = { busy: options.busy ?? false, calls: 0, error: null, reasons: [] };
  const manager = new UpdateManager({
    currentVersion: options.currentVersion ?? '0.1.0',
    userData: tmp,
    relaunchTemp: path.join(tmp, 'temp'),
    transport,
    checkReadiness: async () => {
      readiness.calls += 1;
      if (readiness.error !== null) throw readiness.error;
      const busy = typeof readiness.busy === 'function' ? readiness.busy() : readiness.busy;
      return { busy, reasons: busy ? ['simulated'] : [] };
    },
    log: () => undefined,
    onState: (state) => states.push(state),
    spawn: spawn.spawn,
    exitApp: () => exits.push(Date.now()),
    processPid: 4242,
    progressIntervalMs: 0,
    installExitDelayMs: 20,
    ...(options.managerOptions ?? {}),
  });
  t.after(() => manager.dispose());
  return { tmp, transport, states, exits, spawn, readiness, manager };
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(predicate, options = {}) {
  const timeout = options.timeout ?? 3000;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(5);
  }
  throw new Error('waitFor timed out: ' + (options.label ?? 'condition'));
}

function assertStateShape(state) {
  assert.deepEqual(Object.keys(state).sort(), STATE_FIELDS);
  assert.equal(typeof state.phase, 'string');
  assert.equal(typeof state.currentVersion, 'string');
  assert.ok(state.latestVersion === null || typeof state.latestVersion === 'string');
  assert.ok(state.releaseTitle === null || typeof state.releaseTitle === 'string');
  assert.ok(state.releaseNotes === null || typeof state.releaseNotes === 'string');
  assert.ok(state.publishedAt === null || typeof state.publishedAt === 'string');
  assert.ok(state.assetName === null || typeof state.assetName === 'string');
  assert.ok(state.size === null || typeof state.size === 'number');
  assert.ok(state.checkedAt === null || typeof state.checkedAt === 'string');
  if (state.progress !== null) assert.deepEqual(Object.keys(state.progress).sort(), ['percent', 'received', 'total']);
  if (state.error !== null) assert.deepEqual(Object.keys(state.error).sort(), ['code', 'context', 'message', 'retryable']);
  if (state.installBlockedReason !== null) assert.deepEqual(Object.keys(state.installBlockedReason).sort(), ['code', 'message']);
}

async function prepareReady(harness) {
  let state = await harness.manager.check();
  assert.equal(state.phase, 'available');
  await harness.manager.startDownload();
  await waitFor(() => harness.manager.publicState().phase === 'ready' && harness.manager.downloadPromise === null, { label: 'download ready' });
  return harness.manager.getState();
}

test('strict stable SemVer parsing and numeric comparison', () => {
  assert.deepEqual(parseStableTag('v0.2.0'), { major: 0, minor: 2, patch: 0, version: '0.2.0' });
  assert.deepEqual(parseStableVersion('12.34.56'), { major: 12, minor: 34, patch: 56, version: '12.34.56' });
  for (const bad of ['0.2.0', 'V0.2.0', 'v1.2', 'v1.2.3-beta.1', 'v1.2.3+build', 'v01.2.3', 'v1.02.3', 'v1.2.03', 'v1.2.x', '', null, 3, ' v1.2.3']) {
    assert.equal(parseStableTag(bad), null, String(bad));
  }
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
  assert.equal(compareVersions('0.9.0', '0.10.0'), -1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  assert.equal(isNewerVersion('v0.2.0', '0.1.0'), true);
  assert.equal(isNewerVersion('v0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('v0.0.9', '0.1.0'), false);
  assert.equal(isNewerVersion('v0.2.0-beta.1', '0.1.0'), false);
  assert.throws(() => compareVersions('v0.1.0', '0.1.0'));
});

test('release parsing selects exact stable asset pair and rejects draft/prerelease/invalid/ambiguous/out-of-bounds', () => {
  const raw = makeRelease('0.2.0');
  const parsed = release.parseRelease(raw, '0.1.0');
  assert.equal(parsed.available, true);
  assert.equal(parsed.version, '0.2.0');
  assert.equal(parsed.title, 'Release 0.2.0');
  assert.equal(parsed.notes, 'Notes for 0.2.0');
  assert.equal(parsed.manifest.assetName, 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(parsed.manifest.size, GOOD_ASSET.length);
  assert.equal(parsed.manifest.installerAssetId, INSTALLER_ID);
  assert.equal(parsed.manifest.checksumAssetId, CHECKSUM_ID);
  assert.equal(parsed.manifest.downloadUrl, 'https://api.github.com/repos/Gliese581c/test-assistant/releases/assets/1001');
  assert.equal(parsed.manifest.checksumUrl, 'https://api.github.com/repos/Gliese581c/test-assistant/releases/assets/1002');
  assert.equal(parsed.manifest.sha256, null);
  assert.equal(release.parseRelease(makeRelease('0.1.0'), '0.1.0').available, false);
  assert.equal(release.parseRelease(makeRelease('0.0.9'), '0.1.0').available, false);
  const hugeNotes = 'x'.repeat(9000);
  assert.equal(release.parseRelease(makeRelease('0.2.0', { body: hugeNotes }), '0.1.0').notes.length, release.MAX_RELEASE_NOTES);

  const expectCode = (fn, code) => assert.throws(fn, (error) => error.code === code, code);
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { draft: true }), '0.1.0'), 'INVALID_RELEASE');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { prerelease: true }), '0.1.0'), 'INVALID_RELEASE');
  for (const tag of ['0.2.0', 'v0.2', 'v0.2.0-rc.1', 'v00.2.0']) {
    expectCode(() => release.parseRelease(makeRelease('0.2.0', { tag }), '0.1.0'), 'INVALID_RELEASE');
  }
  expectCode(() => release.parseRelease({ ...raw, draft: undefined }, '0.1.0'), 'INVALID_RELEASE');
  expectCode(() => release.parseRelease(raw, 'dev'), 'INVALID_CURRENT_VERSION');
  expectCode(() => release.parseRelease({ ...raw, assets: undefined }, '0.1.0'), 'INVALID_RELEASE');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: raw.assets.slice(1) }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [raw.assets[0]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [raw.assets[0], raw.assets[0], raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], name: '../TestAssistant-Setup-0.2.0.exe' }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], name: 'testassistant-setup-0.2.0.exe' }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], size: 0 }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], size: 1.5 }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], size: 999 }, raw.assets[1]] }), '0.1.0', { maxAssetBytes: 100 }), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], id: '1001' }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [{ ...raw.assets[0], state: 'starter' }, raw.assets[1]] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [raw.assets[0], { ...raw.assets[1], size: release.MAX_CHECKSUM_BYTES + 1 }] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
  expectCode(() => release.parseRelease(makeRelease('0.2.0', { assets: [raw.assets[0], { ...raw.assets[1], id: 0 }] }), '0.1.0'), 'NO_COMPATIBLE_ASSET');
});

test('checksum parser is strict and safe path resolver blocks traversal', () => {
  const name = 'TestAssistant-Setup-0.2.0.exe';
  assert.equal(release.parseChecksums(GOOD_SHA + '  ' + name + '\r\n', name), GOOD_SHA);
  assert.equal(release.parseChecksums(GOOD_SHA.toUpperCase() + ' *' + name + '\n', name), GOOD_SHA);
  assert.equal(release.parseChecksums('\ufeff' + GOOD_SHA + '  ' + name + '\n' + 'A'.repeat(64) + '  TestAssistant.zip\n', name), GOOD_SHA);
  for (const bad of ['', GOOD_SHA + ' ' + name, GOOD_SHA + '  ../' + name, 'z'.repeat(64) + '  ' + name, GOOD_SHA + '  ' + name + '\n' + GOOD_SHA + '  ' + name, '# comment\n' + GOOD_SHA + '  ' + name, GOOD_SHA + '  other.exe\n', null]) {
    assert.throws(() => release.parseChecksums(bad, name), (error) => error.code === 'INVALID_CHECKSUM', String(bad).slice(0, 80));
  }
  assert.throws(() => release.parseChecksums(GOOD_SHA + '  ' + name + '\n' + GOOD_SHA + '  ' + name + ' \n', name), (error) => error.code === 'INVALID_CHECKSUM');
  const root = path.join(os.tmpdir(), 'ta-updates-root');
  const paths = release.resolveAssetPaths(root, '0.2.0');
  assert.equal(paths.dir, path.resolve(root, '0.2.0'));
  assert.equal(paths.finalPath, path.resolve(root, '0.2.0', name));
  assert.equal(paths.partialPath, paths.finalPath + '.partial');
  for (const [version, assetName] of [['../0.2.0', undefined], ['0.2.0/../../evil', undefined], ['0.2.0-beta.1', undefined], ['0.2.0', '../evil.exe'], ['0.2.0', 'TestAssistant-Setup-0.2.1.exe'], ['0.2.0', 'TestAssistant-Setup-0.2.0.exe:stream']]) {
    assert.throws(() => release.resolveAssetPaths(root, version, assetName), (error) => error.code === 'UNSAFE_PATH', String(version) + ' ' + String(assetName));
  }
  assert.equal(release.expectedAssetName('0.2.0'), name);
  assert.equal(sha256Matches(Buffer.from(GOOD_SHA, 'hex'), GOOD_SHA), true);
  assert.equal(sha256Matches(Buffer.from(GOOD_SHA, 'hex'), '0'.repeat(64)), false);
  assert.equal(sha256Matches(Buffer.alloc(0), 'not-hex'), false);
});

test('manager check reaches available with exact UpdateState fields, public headers only, and persisted checkedAt', async (t) => {
  const h = makeHarness(t);
  const initial = await h.manager.getState();
  assertStateShape(initial);
  assert.equal(initial.phase, 'idle');
  assert.equal(initial.currentVersion, '0.1.0');
  for (const key of ['latestVersion', 'releaseTitle', 'releaseNotes', 'publishedAt', 'assetName', 'size', 'progress', 'checkedAt', 'error', 'installBlockedReason']) assert.equal(initial[key], null);

  const state = await h.manager.check();
  assertStateShape(state);
  assert.equal(state.phase, 'available');
  assert.equal(state.latestVersion, '0.2.0');
  assert.equal(state.releaseTitle, 'Release 0.2.0');
  assert.equal(state.releaseNotes, 'Notes for 0.2.0');
  assert.equal(state.publishedAt, '2026-12-25T01:00:00Z');
  assert.equal(state.assetName, 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(state.size, GOOD_ASSET.length);
  assert.equal(state.progress, null);
  assert.equal(state.error, null);
  assert.equal(state.installBlockedReason, null);
  assert.match(state.checkedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(h.transport.calls.length, 2);
  assert.deepEqual(h.transport.calls.map((call) => call.url), [release.RELEASE_API_URL, release.assetDownloadUrl(CHECKSUM_ID)]);
  assert.equal(h.transport.calls[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(h.transport.calls[0].headers['User-Agent'], 'test-assistant-desktop/0.1.0');
  assert.equal(h.transport.calls[1].headers.Accept, 'application/octet-stream');
  for (const call of h.transport.calls) {
    assert.equal(call.headers.Authorization, undefined);
    assert.equal(call.headers.authorization, undefined);
  }
  const persisted = JSON.parse(fs.readFileSync(path.join(h.tmp, 'updates', 'state.json'), 'utf8'));
  assert.equal(persisted.lastCheckedAt, state.checkedAt);
  assert.equal(persisted.lastVersion, '0.2.0');
  assert.ok(h.states.some((item) => item.phase === 'checking'));
  assert.ok(h.states.every((item) => !Object.prototype.hasOwnProperty.call(item, 'manifest')));
});

test('up-to-date state does not prompt an update and equal/older releases stay stable', async (t) => {
  const h = makeHarness(t);
  h.transport.configureAvailable('0.1.0');
  let state = await h.manager.check();
  assertStateShape(state);
  assert.equal(state.phase, 'up-to-date');
  assert.equal(state.latestVersion, '0.1.0');
  assert.equal(state.assetName, null);
  assert.equal(state.size, null);
  assert.equal(state.error, null);
  h.transport.configureAvailable('0.0.9');
  state = await h.manager.check();
  assert.equal(state.phase, 'up-to-date');
  assert.equal(state.latestVersion, '0.0.9');
});

test('check failures are explicit Chinese errors and 404 is never up-to-date', async (t) => {
  const h = makeHarness(t);
  h.transport.configureStatus(404);
  let state = await h.manager.check();
  assertStateShape(state);
  assert.equal(state.phase, 'error');
  assert.equal(state.error.code, 'SOURCE_NOT_FOUND');
  assert.equal(state.error.context, 'check');
  assert.equal(state.error.retryable, true);
  assert.match(state.error.message, /未找到更新源/);
  assert.match(state.error.message, /尚未公开|暂无 Release/);
  assert.notEqual(state.phase, 'up-to-date');
  assert.equal(state.latestVersion, null);
  assert.ok(state.checkedAt !== null);

  h.transport.configureStatus(200);
  h.transport.releaseError = Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' });
  state = await h.manager.check();
  assert.equal(state.error.code, 'CHECK_NETWORK');
  assert.match(state.error.message, /无法连接更新源/);
  assert.equal(state.error.retryable, true);

  h.transport.releaseError = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
  state = await h.manager.check();
  assert.equal(state.error.code, 'CHECK_TIMEOUT');
  assert.match(state.error.message, /超时/);

  h.transport.releaseError = Object.assign(new Error('limited'), { code: 'RATE_LIMITED' });
  h.transport.releaseStatus = 403;
  // Fake uses explicit releaseError first; clear it and rely on status 403 mapping.
  h.transport.releaseError = null;
  state = await h.manager.check();
  assert.equal(state.error.code, 'RATE_LIMITED');

  h.transport.configureAvailable('0.2.0');
  h.transport.releaseBuf = Buffer.from('{not json', 'utf8');
  state = await h.manager.check();
  assert.equal(state.error.code, 'INVALID_RELEASE');
  assert.match(state.error.message, /更新信息无效/);

  h.transport.configureAvailable('0.2.0', { prerelease: true });
  state = await h.manager.check();
  assert.equal(state.error.code, 'INVALID_RELEASE');

  h.transport.configureAvailable('0.2.0', { assets: makeRelease('0.2.0').assets.slice(1) });
  state = await h.manager.check();
  assert.equal(state.error.code, 'NO_COMPATIBLE_ASSET');
  assert.equal(state.error.message, '未找到可用于当前版本的有效安装包');
  assert.equal(state.error.retryable, false);

  h.transport.configureAvailable('0.2.0', { checksumText: 'broken checksum file' });
  state = await h.manager.check();
  assert.equal(state.error.code, 'INVALID_CHECKSUM');
  assert.match(state.error.message, /校验信息无效/);

  // Manual retry is immediate once the source is valid again.
  h.transport.configureAvailable('0.2.0');
  state = await h.manager.check();
  assert.equal(state.phase, 'available');
  assert.equal(state.error, null);
});

test('download is streamed to a verified final exe with progress, verifying phase, and no lingering partial', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  const started = await h.manager.startDownload();
  assertStateShape(started);
  assert.equal(started.phase, 'downloading');
  assert.deepEqual(started.progress, { received: 0, total: GOOD_ASSET.length, percent: 0 });
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'ready' });
  const ready = await h.manager.getState();
  assertStateShape(ready);
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.progress, null);
  assert.equal(ready.error, null);
  assert.equal(ready.installBlockedReason, null);
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  const finalPath = path.join(dir, 'TestAssistant-Setup-0.2.0.exe');
  const partialPath = finalPath + '.partial';
  assert.deepEqual(fs.readFileSync(finalPath), GOOD_ASSET);
  assert.equal(fs.existsSync(partialPath), false);
  const phases = h.states.map((state) => state.phase);
  assert.ok(phases.includes('downloading'));
  assert.ok(phases.includes('verifying'));
  assert.ok(phases.includes('ready'));
  assert.ok(phases.indexOf('downloading') < phases.indexOf('verifying') && phases.indexOf('verifying') < phases.indexOf('ready'));
  const progressStates = h.states.filter((state) => state.phase === 'downloading' && state.progress !== null);
  assert.ok(progressStates.length >= 2);
  for (let index = 1; index < progressStates.length; index += 1) assert.ok(progressStates[index].progress.received >= progressStates[index - 1].progress.received);
  assert.equal(progressStates[progressStates.length - 1].progress.received, GOOD_ASSET.length);
  assert.equal(progressStates[progressStates.length - 1].progress.percent, 100);
  const downloadCall = h.transport.calls.find((call) => call.kind === 'download');
  assert.equal(downloadCall.url, release.assetDownloadUrl(INSTALLER_ID));
  assert.equal(downloadCall.headers.Authorization, undefined);
  assert.equal(downloadCall.headers.Accept, 'application/octet-stream');
  assert.equal(downloadCall.options.expectedBytes, GOOD_ASSET.length);
  assert.equal(downloadCall.options.maxBytes, GOOD_ASSET.length);
  assert.ok(downloadCall.options.signal instanceof AbortSignal);
  assert.ok(h.readiness.calls >= 1);
  assert.ok(h.states.every((state) => !Object.prototype.hasOwnProperty.call(state, 'manifest')));
});

test('progress events are throttled while every chunk is still hashed into the final verified file', async (t) => {
  const h = makeHarness(t, { managerOptions: { progressIntervalMs: 60_000 } });
  await h.manager.check();
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'throttled ready' });
  const progressStates = h.states.filter((state) => state.phase === 'downloading' && state.progress !== null && state.progress.received > 0);
  assert.ok(progressStates.length <= 2, 'expected first chunk and forced final progress, got ' + String(progressStates.length));
  assert.equal(progressStates[progressStates.length - 1].progress.received, GOOD_ASSET.length);
  const finalPath = path.join(h.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(finalPath)).digest('hex'), GOOD_SHA);
});

test('checksum mismatch fails verification without renaming or executing, removes partial, and can be retried', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  const originalAsset = Buffer.from(h.transport.asset);
  const tampered = Buffer.from(originalAsset);
  tampered[0] ^= 0xff;
  h.transport.asset = tampered;
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'error' && h.manager.downloadPromise === null, { label: 'verify error' });
  const failed = await h.manager.getState();
  assertStateShape(failed);
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.code, 'HASH_MISMATCH');
  assert.equal(failed.error.context, 'verify');
  assert.equal(failed.error.retryable, true);
  assert.match(failed.error.message, /校验失败/);
  assert.equal(failed.progress, null);
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  const finalPath = path.join(dir, 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(fs.existsSync(finalPath), false);
  assert.equal(fs.existsSync(finalPath + '.partial'), false);
  assert.equal(h.spawn.calls.length, 0);
  assert.ok(h.states.some((state) => state.phase === 'verifying'));
  // Retry is allowed from a download/verify error and uses the same validated manifest.
  h.transport.asset = originalAsset;
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'retry ready' });
  assert.equal(fs.readFileSync(finalPath).toString('utf8'), originalAsset.toString('utf8'));
  assert.equal(h.manager.publicState().error, null);
});

test('short download fails size verification and cleans partial', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  h.transport.downloadHandler = async (options) => {
    await options.onChunk(GOOD_ASSET.subarray(0, 5));
    return { statusCode: 200, headers: {}, bytes: 5 };
  };
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'error' && h.manager.downloadPromise === null, { label: 'short size error' });
  const state = h.manager.publicState();
  assert.equal(state.error.code, 'SIZE_MISMATCH');
  assert.equal(state.error.context, 'verify');
  assert.match(state.error.message, /校验失败/);
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  assert.equal(fs.existsSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe')), false);
  assert.equal(fs.existsSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe.partial')), false);
});

test('network/disk/write failures map to simple Chinese retryable download errors and remove partial', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  h.transport.downloadError = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'error' && h.manager.downloadPromise === null, { label: 'network download error' });
  let state = h.manager.publicState();
  assert.equal(state.error.code, 'DOWNLOAD_FAILED');
  assert.equal(state.error.context, 'download');
  assert.equal(state.error.message, '下载失败，请重试');
  const finalPath = path.join(h.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(fs.existsSync(finalPath), false);
  assert.equal(fs.existsSync(finalPath + '.partial'), false);
  h.transport.downloadError = Object.assign(new Error('idle'), { code: 'IDLE_TIMEOUT' });
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'error' && h.manager.downloadPromise === null, { label: 'timeout download error' });
  assert.equal(h.manager.publicState().error.code, 'DOWNLOAD_TIMEOUT');
  assert.match(h.manager.publicState().error.message, /超时/);

  const lowDisk = makeHarness(t, { managerOptions: { freeSpaceMarginBytes: Number.MAX_SAFE_INTEGER } });
  await lowDisk.manager.check();
  await lowDisk.manager.startDownload();
  await waitFor(() => lowDisk.manager.publicState().phase === 'error' && lowDisk.manager.downloadPromise === null, { label: 'disk error' });
  state = lowDisk.manager.publicState();
  assert.equal(state.error.code, 'INSUFFICIENT_DISK');
  assert.equal(state.error.context, 'download');
  assert.match(state.error.message, /磁盘空间不足/);
  assert.equal(lowDisk.transport.calls.some((call) => call.kind === 'download'), false);
});

test('cancelDownload aborts an in-flight download, keeps partial for resume, returns available, and resumes on retry', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  h.transport.downloadHandler = async (options) => {
    await options.onChunk(GOOD_ASSET.subarray(0, 5));
    await new Promise((resolve, reject) => {
      if (options.signal.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    return { statusCode: 200, headers: {}, bytes: 5 };
  };
  await h.manager.startDownload();
  await waitFor(() => h.states.some((state) => state.phase === 'downloading' && state.progress !== null && state.progress.received === 5), { label: 'first chunk' });
  const cancelled = await h.manager.cancelDownload();
  assertStateShape(cancelled);
  assert.equal(cancelled.phase, 'available');
  assert.equal(cancelled.progress, null);
  assert.equal(cancelled.error, null);
  assert.equal(cancelled.installBlockedReason, null);
  const downloadCall = h.transport.calls.find((call) => call.kind === 'download');
  assert.equal(downloadCall.options.signal.aborted, true);
  const finalPath = path.join(h.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe');
  assert.equal(fs.existsSync(finalPath), false);
  assert.deepEqual(fs.readFileSync(finalPath + '.partial'), GOOD_ASSET.subarray(0, 5));
  assert.ok(h.states.some((state) => state.phase === 'available'));
  assert.equal((await h.manager.cancelDownload()).phase, 'available');
  h.transport.downloadHandler = null;
  const resumed = await h.manager.startDownload();
  assert.equal(resumed.progress.received, 5);
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'retry after cancel' });
  const downloads = h.transport.calls.filter((call) => call.kind === 'download');
  assert.equal(downloads.length, 2);
  assert.equal(downloads[1].headers.Range, 'bytes=5-');
  assert.equal(downloads[1].options.rangeStart, 5);
  assert.deepEqual(fs.readFileSync(finalPath), GOOD_ASSET);
  assert.equal(fs.existsSync(finalPath + '.partial'), false);
});

test('interrupted download keeps partial and resumes with Range from the received offset', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  let first = true;
  h.transport.downloadHandler = async (options) => {
    if (first) {
      first = false;
      await options.onChunk(GOOD_ASSET.subarray(0, 7));
      throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    }
    return null;
  };
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'error' && h.manager.downloadPromise === null, { label: 'interrupted error' });
  const state = h.manager.publicState();
  assert.equal(state.error.code, 'DOWNLOAD_FAILED');
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  const finalPath = path.join(dir, 'TestAssistant-Setup-0.2.0.exe');
  const partialPath = finalPath + '.partial';
  assert.equal(fs.existsSync(finalPath), false);
  assert.deepEqual(fs.readFileSync(partialPath), GOOD_ASSET.subarray(0, 7));
  h.transport.downloadHandler = null;
  const resumed = await h.manager.startDownload();
  assert.equal(resumed.phase, 'downloading');
  assert.equal(resumed.progress.received, 7);
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'resumed ready' });
  const downloads = h.transport.calls.filter((call) => call.kind === 'download');
  assert.equal(downloads.length, 2);
  assert.equal(downloads[0].headers.Range, undefined);
  assert.equal(downloads[1].headers.Range, 'bytes=7-');
  assert.equal(downloads[1].options.rangeStart, 7);
  assert.deepEqual(fs.readFileSync(finalPath), GOOD_ASSET);
  assert.equal(fs.existsSync(partialPath), false);
});

test('server ignoring Range resets the partial file and completes a full download', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(dir, 'TestAssistant-Setup-0.2.0.exe');
  const partialPath = finalPath + '.partial';
  fs.writeFileSync(partialPath, GOOD_ASSET.subarray(0, 5));
  h.transport.ignoreRange = true;
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'full after ignored range' });
  const downloads = h.transport.calls.filter((call) => call.kind === 'download');
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].headers.Range, 'bytes=5-');
  assert.deepEqual(fs.readFileSync(finalPath), GOOD_ASSET);
  assert.equal(fs.existsSync(partialPath), false);
});

test('a complete partial is verified without another network request', async (t) => {
  const h = makeHarness(t);
  await h.manager.check();
  const dir = path.join(h.tmp, 'updates', '0.2.0');
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(dir, 'TestAssistant-Setup-0.2.0.exe');
  fs.writeFileSync(finalPath + '.partial', GOOD_ASSET);
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'complete partial ready' });
  assert.equal(h.transport.calls.filter((call) => call.kind === 'download').length, 0);
  assert.deepEqual(fs.readFileSync(finalPath), GOOD_ASSET);
  assert.equal(fs.existsSync(finalPath + '.partial'), false);
});

test('automatic checks start after the injected delay, repeat on the interval, stay silent/check-only, and never override ready/downloading', async (t) => {
  const h = makeHarness(t, { managerOptions: { autoCheckDelayMs: 35, autoCheckIntervalMs: 55 } });
  h.transport.configureStatus(404);
  h.manager.startAutoCheck();
  await sleep(10);
  assert.equal(h.transport.calls.length, 0);
  await waitFor(() => h.transport.calls.filter((call) => call.kind === 'fetch' && call.url === release.RELEASE_API_URL).length >= 2, { timeout: 1500, label: 'periodic auto checks' });
  assert.equal(h.transport.calls.some((call) => call.kind === 'download'), false);
  assert.equal(h.manager.publicState().phase, 'error');
  assert.equal(h.manager.publicState().error.code, 'SOURCE_NOT_FOUND');
  h.manager.dispose();
  const settled = h.transport.calls.length;
  await sleep(130);
  assert.equal(h.transport.calls.length, settled, 'dispose must stop the periodic timer');

  const manual = makeHarness(t);
  let state = await manual.manager.check();
  assert.equal(state.phase, 'available');
  const releaseCalls = manual.transport.calls.filter((call) => call.kind === 'fetch' && call.url === release.RELEASE_API_URL).length;
  manual.transport.downloadHandler = async (options) => {
    await options.onChunk(GOOD_ASSET.subarray(0, 4));
    await new Promise((resolve, reject) => {
      if (options.signal.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  await manual.manager.startDownload();
  await waitFor(() => manual.states.some((item) => item.phase === 'downloading' && item.progress !== null && item.progress.received === 4), { label: 'manual downloading' });
  const duringDownload = await manual.manager.check();
  assert.equal(duringDownload.phase, 'downloading');
  assert.equal(manual.transport.calls.filter((call) => call.kind === 'fetch' && call.url === release.RELEASE_API_URL).length, releaseCalls);
  await manual.manager.cancelDownload();
  manual.transport.downloadHandler = null;
  await manual.manager.startDownload();
  await waitFor(() => manual.manager.publicState().phase === 'ready' && manual.manager.downloadPromise === null, { label: 'manual ready' });
  const duringReady = await manual.manager.check();
  assert.equal(duringReady.phase, 'ready');
  assert.equal(manual.transport.calls.filter((call) => call.kind === 'fetch' && call.url === release.RELEASE_API_URL).length, releaseCalls);
  assert.equal(manual.transport.calls.filter((call) => call.kind === 'download').length, 2);
});

test('startup cleanup removes stale tmp files but keeps resumable partial and verified installers', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-updater-clean-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'updates', '0.2.0');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe.partial'), 'partial');
  fs.writeFileSync(path.join(dir, 'install-status.json.tmp'), 'temp');
  fs.writeFileSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe'), 'verified-old');
  fs.writeFileSync(path.join(tmp, 'updates', 'state.json'), '{}');
  const manager = new UpdateManager({ currentVersion: '0.1.0', userData: tmp, transport: new FakeTransport(), checkReadiness: async () => ({ busy: false, reasons: [] }), log: () => undefined });
  t.after(() => manager.dispose());
  assert.equal(fs.readFileSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe.partial'), 'utf8'), 'partial');
  assert.equal(fs.existsSync(path.join(dir, 'install-status.json.tmp')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'TestAssistant-Setup-0.2.0.exe'), 'utf8'), 'verified-old');
  assert.equal(fs.existsSync(path.join(tmp, 'updates', 'state.json')), true);
});

test('install is refused unless ready or confirmed; busy state updates installBlockedReason and returns exact BUSY contract', async (t) => {
  const h = makeHarness(t);
  let result = await h.manager.install();
  assert.deepEqual(result, { ok: false, code: 'NOT_READY', message: '更新尚未准备就绪' });
  await h.manager.check();
  result = await h.manager.install(true);
  assert.deepEqual(result, { ok: false, code: 'NOT_READY', message: '更新尚未准备就绪' });
  assert.equal(h.spawn.calls.length, 0);

  h.readiness.busy = true;
  let state = await prepareReady(h);
  assertStateShape(state);
  assert.equal(state.phase, 'ready');
  assert.equal(state.error, null);
  assert.deepEqual(state.installBlockedReason, { code: 'BUSY', message: '请先停止运行中的任务' });
  assert.deepEqual(h.manager.publicState().installBlockedReason, { code: 'BUSY', message: '请先停止运行中的任务' });
  result = await h.manager.install(true);
  assert.deepEqual(result, { ok: false, code: 'BUSY', message: '请先停止运行中的任务' });
  assert.equal(h.manager.publicState().phase, 'ready');
  assert.equal(h.manager.publicState().error, null);
  assert.equal(h.spawn.calls.length, 0);
  assert.equal(h.exits.length, 0);

  h.readiness.busy = false;
  state = await h.manager.getState();
  assert.equal(state.installBlockedReason, null);
  assert.equal(state.error, null);
  assert.ok(h.readiness.calls >= 2);

  h.readiness.error = Object.assign(new Error('backend down'), { code: 'READINESS_UNAVAILABLE' });
  result = await h.manager.install(true);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'READINESS_UNAVAILABLE');
  assert.equal(h.manager.publicState().phase, 'ready');
  assert.equal(h.manager.publicState().installBlockedReason.code, 'READINESS_UNAVAILABLE');
  assert.equal(h.spawn.calls.length, 0);
});

test('download completion detects busy before reporting ready and getState refreshes busy', async (t) => {
  const h = makeHarness(t);
  h.readiness.busy = true;
  await h.manager.check();
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'ready busy detected' });
  assert.deepEqual(h.manager.publicState().installBlockedReason, { code: 'BUSY', message: '请先停止运行中的任务' });
  assert.ok(h.states.some((state) => state.phase === 'ready' && state.installBlockedReason && state.installBlockedReason.code === 'BUSY'));
  h.readiness.busy = false;
  const state = await h.manager.getState();
  assert.equal(state.installBlockedReason, null);
  assert.equal(state.phase, 'ready');
});

test('install spawns only the internally verified wrapper with fixed argv, enters installing, then exits after IPC response delay', async (t) => {
  const h = makeHarness(t, { managerOptions: { installExitDelayMs: 45 } });
  const ready = await prepareReady(h);
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.installBlockedReason, null);
  const denied = await h.manager.install(false);
  assert.deepEqual(denied, { ok: false, code: 'NOT_CONFIRMED', message: '请先确认安装更新' });
  assert.equal(h.spawn.calls.length, 0);
  assert.equal(h.manager.publicState().phase, 'ready');

  const before = Date.now();
  const result = await h.manager.install();
  assert.deepEqual(result, { ok: true });
  const state = await h.manager.getState();
  assertStateShape(state);
  assert.equal(state.phase, 'installing');
  assert.equal(state.error, null);
  assert.equal(state.installBlockedReason, null);
  assert.equal(h.exits.length, 0, 'quit must be delayed so IPC can return first');
  assert.equal(h.spawn.calls.length, 1);
  const expectedExe = path.join(h.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe');
  const expectedArgs = ['/S', '--wait-pid=4242', '--status-file=' + path.join(h.tmp, 'updates', 'install-status.json'), '--relaunch-temp=' + path.join(h.tmp, 'temp')];
  assert.equal(h.spawn.calls[0].command, expectedExe);
  assert.deepEqual(h.spawn.calls[0].args, expectedArgs);
  assert.equal(h.spawn.calls[0].options.detached, true);
  assert.equal(h.spawn.calls[0].options.stdio, 'ignore');
  assert.equal(h.spawn.calls[0].options.windowsHide, true);
  assert.equal(h.spawn.calls[0].options.shell, false);
  assert.equal(h.spawn.children[0].unrefCalled, true);
  assert.ok(h.states.some((item) => item.phase === 'installing'));
  await waitFor(() => h.exits.length === 1, { label: 'delayed exitApp' });
  assert.ok(h.exits[0] - before >= 40);
  assert.equal(h.spawn.calls[0].args.includes('token'), false);
});

test('install spawn failure preserves ready/error and a later retry succeeds', async (t) => {
  const h = makeHarness(t);
  await prepareReady(h);
  h.spawn.setBehavior('error');
  let result = await h.manager.install();
  assert.deepEqual(result, { ok: false, code: 'INSTALL_SPAWN_FAILED', message: '启动更新程序失败，请重试' });
  let state = await h.manager.getState();
  assertStateShape(state);
  assert.equal(state.phase, 'ready');
  assert.deepEqual(state.error, { code: 'INSTALL_SPAWN_FAILED', message: '启动更新程序失败，请重试', context: 'install', retryable: true });
  assert.equal(state.installBlockedReason, null);
  assert.equal(h.exits.length, 0);
  assert.equal(h.spawn.calls.length, 1);
  h.spawn.setBehavior('throw');
  result = await h.manager.install();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INSTALL_SPAWN_FAILED');
  assert.equal(h.manager.publicState().phase, 'ready');
  assert.equal(h.exits.length, 0);
  h.spawn.setBehavior('spawn');
  result = await h.manager.install();
  assert.deepEqual(result, { ok: true });
  state = await h.manager.getState();
  assert.equal(state.phase, 'installing');
  assert.equal(state.error, null);
  assert.equal(h.spawn.calls.length, 3);
  await waitFor(() => h.exits.length === 1, { label: 'retry exit' });
});

test('install re-hashes the ready file and refuses a tampered or missing installer without spawning', async (t) => {
  const h = makeHarness(t);
  await prepareReady(h);
  const finalPath = path.join(h.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe');
  const tampered = Buffer.from(GOOD_ASSET);
  tampered[0] ^= 0xff;
  fs.writeFileSync(finalPath, tampered);
  const result = await h.manager.install(true);
  assert.deepEqual(result, { ok: false, code: 'HASH_MISMATCH', message: '校验失败：安装包已损坏，请重新下载' });
  const state = await h.manager.getState();
  assertStateShape(state);
  assert.equal(state.phase, 'error');
  assert.equal(state.error.code, 'HASH_MISMATCH');
  assert.equal(state.error.context, 'verify');
  assert.equal(state.error.retryable, true);
  assert.equal(state.installBlockedReason, null);
  assert.equal(h.spawn.calls.length, 0);
  assert.equal(h.exits.length, 0);
  assert.equal(fs.existsSync(finalPath), false);
  // Retry download from the verify error is permitted.
  await h.manager.startDownload();
  await waitFor(() => h.manager.publicState().phase === 'ready' && h.manager.downloadPromise === null, { label: 'redownload after tamper' });
  const retry = await h.manager.install();
  assert.deepEqual(retry, { ok: true });
  assert.equal(h.spawn.calls.length, 1);

  const second = makeHarness(t);
  await prepareReady(second);
  fs.unlinkSync(path.join(second.tmp, 'updates', '0.2.0', 'TestAssistant-Setup-0.2.0.exe'));
  const missing = await second.manager.install();
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'FILE_UNAVAILABLE');
  assert.equal(second.manager.publicState().phase, 'error');
  assert.equal(second.spawn.calls.length, 0);
});

test('IPC sender authorization accepts only the main window on the current backend origin', () => {
  const webContents = {};
  const window = { webContents, isDestroyed: () => false };
  const backend = 'http://127.0.0.1:51999';
  const event = (senderFrame, sender = webContents) => ({ sender, senderFrame });
  assert.equal(isTrustedUpdaterSender(event({ url: backend + '/app/workbench' }), window, backend), true);
  assert.equal(isTrustedUpdaterSender(event({ url: backend + '/' + 'x'.repeat(10) }), window, backend), true);
  assert.equal(isTrustedUpdaterSender(event({ url: 'http://127.0.0.1:52000/' }), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: 'http://localhost:51999/' }), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: 'https://127.0.0.1:51999/' }), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: backend + '/' }, {}), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: 'data:text/html,x' }), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event(null), window, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: backend + '/' }), { webContents, isDestroyed: () => true }, backend), false);
  assert.equal(isTrustedUpdaterSender(event({ url: backend + '/' }), window, ''), false);
  assert.equal(isTrustedUpdaterSender(event({ url: 'http://user:pass@127.0.0.1:51999/' }), window, backend), false);
});

test('preload exposes only the whitelisted updater bridge and unsubscribe works', async () => {
  assert.deepEqual(Object.values(CHANNELS).sort(), ['updater:cancel-download', 'updater:check', 'updater:get-state', 'updater:install', 'updater:start-download', 'updater:state']);
  const invokes = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke: (...args) => { invokes.push(args); return Promise.resolve({ phase: 'idle' }); },
    on: (channel, handler) => { if (!listeners.has(channel)) listeners.set(channel, []); listeners.get(channel).push(handler); },
    removeListener: (channel, handler) => { const list = listeners.get(channel) ?? []; const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); },
  };
  let exposed = null;
  const electronMock = { contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'testAssistantUpdater') exposed = api; } }, ipcRenderer };
  const originalLoad = Module._load;
  const preloadPath = path.join(repo, 'desktop', 'preload-updater.cjs');
  Module._load = function patched(request, parent, isMain) { if (request === 'electron') return electronMock; return originalLoad.call(this, request, parent, isMain); };
  try {
    delete require.cache[require.resolve(preloadPath)];
    require(preloadPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[require.resolve(preloadPath)];
  }
  assert.ok(exposed !== null);
  assert.deepEqual(Object.keys(exposed).sort(), ['cancelDownload', 'check', 'getState', 'install', 'onState', 'startDownload']);
  await exposed.getState();
  await exposed.check();
  await exposed.startDownload();
  await exposed.cancelDownload();
  await exposed.install(true);
  await exposed.install('unexpected');
  assert.deepEqual(invokes, [
    ['updater:get-state'], ['updater:check'], ['updater:start-download'], ['updater:cancel-download'], ['updater:install', true], ['updater:install', undefined],
  ]);
  const seen = [];
  const unsubscribe = exposed.onState((state) => seen.push(state));
  for (const handler of listeners.get('updater:state') ?? []) handler({}, { phase: 'available' });
  assert.deepEqual(seen, [{ phase: 'available' }]);
  unsubscribe();
  assert.equal((listeners.get('updater:state') ?? []).length, 0);
  assert.equal(typeof exposed.onState(null), 'function');
});

test('read-only backend readiness probe detects resident, simulation, run, and worker activity and fails closed', async (t) => {
  const state = { resident: null, sims: [], runs: [], active: 0, waiting: 0, fail: false, delayMs: 0 };
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const send = () => {
      if (state.fail) { response.writeHead(500, { 'content-type': 'application/json' }); response.end('{}'); return; }
      let body;
      if (pathname === '/api/resident/active') body = { run: state.resident };
      else if (pathname === '/api/sim/runs') body = { runs: state.sims };
      else if (pathname === '/api/runs') body = { runs: state.runs };
      else if (pathname === '/api/health') body = { ok: true, worker: { ok: true, result: { pool: { active: state.active, waiting: state.waiting } } } };
      else { response.writeHead(404); response.end('{}'); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (state.delayMs > 0) setTimeout(send, state.delayMs); else send();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + String(server.address().port);
  let result = await probeBackendReadiness(base, { timeoutMs: 500 });
  assert.deepEqual(result, { busy: false, reasons: [] });
  state.resident = { status: 'running' };
  assert.equal((await probeBackendReadiness(base)).busy, true);
  assert.ok((await probeBackendReadiness(base)).reasons.includes('resident'));
  state.resident = { status: 'stopped' };
  assert.equal((await probeBackendReadiness(base)).busy, false);
  state.resident = null;
  state.sims = [{ status: 'paused' }];
  assert.ok((await probeBackendReadiness(base)).reasons.includes('simulation'));
  state.sims = [{ status: 'completed' }];
  state.runs = [{ status: 'queued' }];
  assert.ok((await probeBackendReadiness(base)).reasons.includes('runs'));
  state.runs = [{ status: 'stopped' }];
  state.waiting = 1;
  assert.ok((await probeBackendReadiness(base)).reasons.includes('worker'));
  state.waiting = 0;
  state.active = 2;
  assert.ok((await probeBackendReadiness(base)).reasons.includes('worker'));
  state.active = 0;
  state.fail = true;
  await assert.rejects(probeBackendReadiness(base), (error) => error.code === 'READINESS_UNAVAILABLE');
  state.fail = false;
  state.delayMs = 120;
  await assert.rejects(probeBackendReadiness(base, { timeoutMs: 25 }), (error) => error.code === 'READINESS_TIMEOUT');
  state.delayMs = 0;
  await assert.rejects(probeBackendReadiness('not-a-url'), (error) => error.code === 'READINESS_UNAVAILABLE');
});

test('streaming transport enforces HTTPS/host/redirect/size/timeout/idle/abort rules with an injected local request implementation', async (t) => {
  const authSeen = [];
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    authSeen.push({ pathname, authorization: request.headers.authorization ?? null });
    if (pathname === '/data') { response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '5' }); response.end('hello'); return; }
    if (pathname === '/missing') { response.writeHead(404, { 'content-type': 'text/plain', 'content-length': '9' }); response.end('not found'); return; }
    if (pathname === '/redirect') { response.writeHead(302, { location: '/data' }); response.end(); return; }
    if (pathname === '/loopA') { response.writeHead(302, { location: '/loopB' }); response.end(); return; }
    if (pathname === '/loopB') { response.writeHead(302, { location: '/loopA' }); response.end(); return; }
    if (pathname === '/to-other-host') { response.writeHead(302, { location: 'http://example.invalid/data' }); response.end(); return; }
    if (pathname === '/to-http') { response.writeHead(302, { location: 'http://user:pass@127.0.0.1/data' }); response.end(); return; }
    if (pathname === '/big') { response.writeHead(200, { 'content-type': 'text/plain' }); response.end(Buffer.alloc(64, 65)); return; }
    if (pathname === '/chunks') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write('abc');
      setTimeout(() => response.end('def'), 10);
      return;
    }
    if (pathname === '/range') {
      const body = Buffer.from('abcdef');
      const match = /^bytes=(\d+)-$/.exec(String(request.headers.range ?? ''));
      if (match) {
        const start = Number(match[1]);
        response.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': String(body.length - start), 'content-range': 'bytes ' + String(start) + '-' + String(body.length - 1) + '/' + String(body.length) });
        response.end(body.subarray(start));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) });
      response.end(body);
      return;
    }
    if (pathname === '/slow') return;
    if (pathname === '/idle') { response.writeHead(200, { 'content-type': 'text/plain' }); response.write('part'); return; }
    response.writeHead(404); response.end('x');
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(() => resolve())); });
  const origin = 'http://127.0.0.1:' + String(server.address().port);
  const transport = createTransport({ request: http.request.bind(http), allowHttp: true, allowedHosts: ['127.0.0.1'], maxRedirects: 2 });

  let response = await transport.fetchBuffer(origin + '/redirect', { timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 100 });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.toString('utf8'), 'hello');
  response = await transport.fetchBuffer(origin + '/missing', { timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 100 });
  assert.equal(response.statusCode, 404);
  assert.equal(response.body.length, 0);
  await assert.rejects(transport.fetchBuffer(origin + '/big', { timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 10 }), (error) => error.code === 'RESPONSE_TOO_LARGE');
  await assert.rejects(transport.fetchBuffer(origin + '/loopA', { timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 100 }), (error) => error.code === 'REDIRECT_LIMIT');
  await assert.rejects(transport.fetchBuffer(origin + '/to-other-host', { timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 100 }), (error) => error.code === 'UNSAFE_URL');
  await assert.rejects(transport.fetchBuffer(origin + '/slow', { timeoutMs: 40, idleTimeoutMs: 500, maxBytes: 100 }), (error) => error.code === 'TIMEOUT');
  await assert.rejects(transport.fetchBuffer(origin + '/idle', { timeoutMs: 200, idleTimeoutMs: 40, maxBytes: 100 }), (error) => error.code === 'IDLE_TIMEOUT');
  await assert.rejects(transport.download(origin + '/data', { expectedBytes: 3, maxBytes: 100, timeoutMs: 200, idleTimeoutMs: 500 }), (error) => error.code === 'SIZE_MISMATCH');
  const chunks = [];
  const download = await transport.download(origin + '/chunks', { expectedBytes: 6, maxBytes: 6, timeoutMs: 500, idleTimeoutMs: 500, onChunk: (chunk) => { chunks.push(Buffer.from(chunk)); } });
  assert.equal(download.bytes, 6);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'abcdef');
  const rangedChunks = [];
  let rangeStatus = 0;
  const ranged = await transport.download(origin + '/range', {
    headers: { Range: 'bytes=3-' }, rangeStart: 3, expectedBytes: 6, maxBytes: 6, timeoutMs: 500, idleTimeoutMs: 500,
    onResponse: (info) => { rangeStatus = info.statusCode; },
    onChunk: (chunk) => { rangedChunks.push(Buffer.from(chunk)); },
  });
  assert.equal(rangeStatus, 206);
  assert.equal(ranged.statusCode, 206);
  assert.equal(ranged.bytes, 3);
  assert.equal(Buffer.concat(rangedChunks).toString('utf8'), 'def');
  const controller = new AbortController();
  const aborted = transport.download(origin + '/idle', { signal: controller.signal, timeoutMs: 500, idleTimeoutMs: 5000, maxBytes: 100, onChunk: () => undefined });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(aborted, (error) => error.name === 'AbortError');
  response = await transport.fetchBuffer(origin + '/data', { headers: { Authorization: 'Bearer should-not-be-forwarded', 'X-Test': 'ok' }, timeoutMs: 500, idleTimeoutMs: 500, maxBytes: 100 });
  assert.equal(response.statusCode, 200);
  assert.ok(authSeen.length > 0 && authSeen.every((entry) => entry.authorization === null));

  const strict = createTransport({ request: http.request.bind(http) });
  assert.throws(() => strict.validateUrl('http://api.github.com/repos/Gliese581c/test-assistant/releases/latest'), (error) => error.code === 'UNSAFE_URL');
  assert.throws(() => strict.validateUrl('https://evil.example/release'), (error) => error.code === 'UNSAFE_URL');
  assert.throws(() => strict.validateUrl('https://api.github.com:8443/x'), (error) => error.code === 'UNSAFE_URL');
  assert.throws(() => strict.validateUrl('https://user:pass@api.github.com/x'), (error) => error.code === 'UNSAFE_URL');
  assert.throws(() => strict.validateUrl('http://127.0.0.1:' + String(server.address().port) + '/data'), (error) => error.code === 'UNSAFE_URL');
  assert.equal(strict.validateUrl('https://api.github.com/repos/Gliese581c/test-assistant/releases/latest').hostname, 'api.github.com');
  const insecureRedirect = createTransport({ request: http.request.bind(http), allowHttp: true, allowedHosts: ['127.0.0.1'], maxRedirects: 2 });
  await assert.rejects(insecureRedirect.fetchBuffer(origin + '/to-http', { timeoutMs: 300, idleTimeoutMs: 300, maxBytes: 100 }), (error) => error.code === 'UNSAFE_URL');
});

test('installer wrapper Python helper and orchestration unit tests pass', () => {
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['-m', 'unittest', 'discover', '-s', 'desktop/tests', '-p', 'test_installer_wrapper.py', '-v'], { cwd: repo, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, (result.stdout ?? '') + '\n' + (result.stderr ?? ''));
});
