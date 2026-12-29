'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const {
  RELEASE_API_URL, CHECKSUM_ASSET_NAME, MAX_ASSET_BYTES, MAX_CHECKSUM_BYTES,
  ReleaseValidationError, parseRelease, parseChecksums, resolveAssetPaths,
} = require('./release.cjs');
const { parseStableVersion, parseStableTag, compareParsed } = require('./semver.cjs');
const { createTransport } = require('./transport.cjs');
const { probeBackendReadiness } = require('./readiness.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTO_CHECK_DELAY_MS = 15000;
const CHECK_TIMEOUT_MS = 15000;
const DOWNLOAD_HEADERS_TIMEOUT_MS = 15000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30000;
const INSTALL_EXIT_DELAY_MS = 300;
const SPAWN_CONFIRM_TIMEOUT_MS = 3000;
const PROGRESS_INTERVAL_MS = 150;
const FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
const MAX_RELEASE_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'test-assistant-desktop';

class VerifyFailure extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VerifyFailure';
    this.code = code;
  }
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function isActiveDownloadPhase(phase) {
  return phase === 'downloading' || phase === 'verifying';
}

function createEmptyState(currentVersion) {
  return {
    phase: 'idle',
    currentVersion,
    latestVersion: null,
    releaseTitle: null,
    releaseNotes: null,
    publishedAt: null,
    assetName: null,
    size: null,
    progress: null,
    checkedAt: null,
    error: null,
    installBlockedReason: null,
  };
}

function cloneState(state) {
  return {
    phase: state.phase,
    currentVersion: state.currentVersion,
    latestVersion: state.latestVersion,
    releaseTitle: state.releaseTitle,
    releaseNotes: state.releaseNotes,
    publishedAt: state.publishedAt,
    assetName: state.assetName,
    size: state.size,
    progress: state.progress === null ? null : { received: state.progress.received, total: state.progress.total, percent: state.progress.percent },
    checkedAt: state.checkedAt,
    error: state.error === null ? null : { code: state.error.code, message: state.error.message, context: state.error.context, retryable: state.error.retryable },
    installBlockedReason: state.installBlockedReason === null ? null : { code: state.installBlockedReason.code, message: state.installBlockedReason.message },
  };
}

function sha256Matches(actualBuffer, expectedHex) {
  if (!/^[0-9a-f]{64}$/i.test(String(expectedHex ?? ''))) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  return expected.length === 32 && actualBuffer.length === 32 && actualBuffer.length === expected.length && crypto.timingSafeEqual(actualBuffer, expected);
}

function checkErrorFrom(error) {
  const code = error && error.code;
  if (error instanceof ReleaseValidationError) {
    if (code === 'NO_COMPATIBLE_ASSET') return { code, message: '未找到可用于当前版本的有效安装包', retryable: false };
    if (code === 'INVALID_CHECKSUM') return { code, message: '检查失败：更新校验信息无效', retryable: false };
    if (code === 'INVALID_CURRENT_VERSION') return { code, message: '检查失败：当前版本格式无效', retryable: false };
    return { code: code || 'INVALID_RELEASE', message: '检查失败：更新信息无效', retryable: false };
  }
  if (code === 'SOURCE_NOT_FOUND') return { code, message: '检查失败：未找到更新源（仓库可能尚未公开或暂无 Release）', retryable: true };
  if (code === 'RATE_LIMITED') return { code, message: '检查失败：更新源访问受限，请稍后重试', retryable: true };
  if (code === 'CHECK_HTTP_ERROR') return { code, message: '检查失败：更新源返回异常状态', retryable: true };
  if (code === 'TIMEOUT' || code === 'IDLE_TIMEOUT') return { code: 'CHECK_TIMEOUT', message: '检查失败：连接更新源超时，请稍后重试', retryable: true };
  if (code === 'RESPONSE_TOO_LARGE' || code === 'UNSAFE_URL' || code === 'BAD_REDIRECT' || code === 'REDIRECT_LIMIT') return { code: 'INVALID_RELEASE', message: '检查失败：更新信息无效', retryable: false };
  return { code: 'CHECK_NETWORK', message: '检查失败：无法连接更新源，请检查网络后重试', retryable: true };
}

function downloadErrorFrom(error) {
  const code = error && error.code;
  if (code === 'ENOSPC' || code === 'INSUFFICIENT_DISK') return { code: 'INSUFFICIENT_DISK', message: '下载失败：磁盘空间不足', retryable: true };
  if (code === 'EACCES' || code === 'EPERM' || code === 'DOWNLOAD_WRITE_FAILED') return { code: 'DOWNLOAD_WRITE_FAILED', message: '下载失败：无法写入更新文件，请检查目录权限', retryable: true };
  if (code === 'TIMEOUT' || code === 'IDLE_TIMEOUT' || code === 'DOWNLOAD_TIMEOUT') return { code: 'DOWNLOAD_TIMEOUT', message: '下载失败：连接超时，请重试', retryable: true };
  return { code: 'DOWNLOAD_FAILED', message: '下载失败，请重试', retryable: true };
}

class UpdateManager {
  constructor(options = {}) {
    if (typeof options.currentVersion !== 'string' || typeof options.userData !== 'string' || options.userData === '') {
      throw new TypeError('UpdateManager requires currentVersion and userData');
    }
    this.currentVersion = options.currentVersion;
    this.userData = path.resolve(options.userData);
    this.updatesRoot = path.join(this.userData, 'updates');
    this.stateFile = path.join(this.updatesRoot, 'state.json');
    this.statusFile = path.join(this.updatesRoot, 'install-status.json');
    this.relaunchTemp = path.resolve(options.relaunchTemp ?? path.join(this.userData, 'temp'));
    this.fs = options.fs ?? fs;
    this.transport = options.transport ?? createTransport();
    this.log = typeof options.log === 'function' ? options.log : () => undefined;
    this.onState = typeof options.onState === 'function' ? options.onState : () => undefined;
    this.getBackendBaseUrl = typeof options.getBackendBaseUrl === 'function' ? options.getBackendBaseUrl : () => options.backendBaseUrl ?? '';
    this.checkReadiness = typeof options.checkReadiness === 'function'
      ? options.checkReadiness
      : (baseUrl) => probeBackendReadiness(baseUrl, { timeoutMs: this.readinessTimeoutMs });
    this.spawnImpl = typeof options.spawn === 'function' ? options.spawn : defaultSpawn;
    this.exitApp = typeof options.exitApp === 'function' ? options.exitApp : () => undefined;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.releaseApiUrl = typeof options.releaseApiUrl === 'string' ? options.releaseApiUrl : RELEASE_API_URL;
    this.processPid = Number.isInteger(options.processPid) ? options.processPid : process.pid;
    this.autoCheckDelayMs = options.autoCheckDelayMs ?? AUTO_CHECK_DELAY_MS;
    this.autoCheckIntervalMs = options.autoCheckIntervalMs ?? DAY_MS;
    this.checkTimeoutMs = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? 2500;
    this.downloadHeadersTimeoutMs = options.downloadHeadersTimeoutMs ?? DOWNLOAD_HEADERS_TIMEOUT_MS;
    this.downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
    this.progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
    this.installExitDelayMs = options.installExitDelayMs ?? INSTALL_EXIT_DELAY_MS;
    this.spawnConfirmTimeoutMs = options.spawnConfirmTimeoutMs ?? SPAWN_CONFIRM_TIMEOUT_MS;
    this.maxAssetBytes = options.maxAssetBytes ?? MAX_ASSET_BYTES;
    this.freeSpaceMarginBytes = options.freeSpaceMarginBytes ?? FREE_SPACE_MARGIN_BYTES;
    this.state = createEmptyState(this.currentVersion);
    this.manifest = null;
    this.checkPromise = null;
    this.downloadPromise = null;
    this.abortController = null;
    this.cancelRequested = false;
    this.autoTimer = null;
    this.autoStarted = false;
    this.disposed = false;
    try { this.fs.mkdirSync(this.updatesRoot, { recursive: true }); } catch (error) { this.log('updater: cannot create updates directory code=' + String(error.code || 'unknown')); }
    try { this.fs.mkdirSync(this.relaunchTemp, { recursive: true }); } catch {}
    this.cleanupStaleSync();
  }

  publicState() { return cloneState(this.state); }

  emit() {
    const snapshot = this.publicState();
    try { this.onState(snapshot); } catch (error) { this.log('updater: state listener failed code=' + String(error && error.code || 'unknown')); }
  }

  logState(message) { this.log('updater: ' + message); }

  cleanupStaleSync() {
    const walk = (dir) => {
      let entries;
      try { entries = this.fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') this.log('updater: cleanup scan failed code=' + String(error.code || 'unknown')); return; }
      for (const entry of entries) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(child); continue; }
        if (entry.name.endsWith('.tmp')) {
          try { this.fs.unlinkSync(child); this.logState('removed stale temporary file'); } catch (error) { if (error.code !== 'ENOENT') this.log('updater: cleanup failed code=' + String(error.code || 'unknown')); }
        }
      }
    };
    walk(this.updatesRoot);
  }

  nowIso() { return new Date(this.now()).toISOString(); }

  apiHeaders(accept) {
    return { Accept: accept, 'User-Agent': USER_AGENT + '/' + this.currentVersion, 'X-GitHub-Api-Version': '2022-11-28' };
  }

  assetHeaders() {
    return { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT + '/' + this.currentVersion, 'X-GitHub-Api-Version': '2022-11-28' };
  }

  async persistCheckedAt() {
    try {
      await this.fs.promises.writeFile(this.stateFile, JSON.stringify({ lastCheckedAt: this.state.checkedAt, lastVersion: this.state.latestVersion }) + '\n', 'utf8');
    } catch (error) {
      this.log('updater: state persist failed code=' + String(error && error.code || 'unknown'));
    }
  }

  async getState() {
    if (this.state.phase === 'ready') await this.refreshBusy();
    return this.publicState();
  }

  async refreshBusy() {
    if (this.state.phase !== 'ready') return { blocked: false };
    let result;
    try {
      result = await this.checkReadiness(this.getBackendBaseUrl());
    } catch (error) {
      if (this.state.phase !== 'ready') return { blocked: false };
      const message = error && error.code === 'READINESS_TIMEOUT' ? '无法确认任务状态，请稍后重试' : '无法确认任务状态，请稍后重试';
      return this.setBlocked('READINESS_UNAVAILABLE', message);
    }
    if (this.state.phase !== 'ready') return { blocked: false };
    if (result && result.busy) return this.setBlocked('BUSY', '请先停止运行中的任务');
    return this.setBlocked(null, null);
  }

  setBlocked(code, message) {
    const next = code === null ? null : { code, message };
    const current = this.state.installBlockedReason;
    if ((next === null && current === null) || (next !== null && current !== null && next.code === current.code && next.message === current.message)) {
      return next === null ? { blocked: false } : { blocked: true, code: next.code, message: next.message };
    }
    this.state.installBlockedReason = next;
    this.emit();
    return next === null ? { blocked: false } : { blocked: true, code: next.code, message: next.message };
  }

  async check() {
    if (this.checkPromise !== null) return await this.checkPromise;
    const phase = this.state.phase;
    if (['checking', 'downloading', 'verifying', 'ready', 'installing'].includes(phase)) return this.getState();
    const promise = this.runCheck();
    this.checkPromise = promise;
    try { return await promise; }
    finally { if (this.checkPromise === promise) this.checkPromise = null; }
  }

  clearReleaseFields() {
    this.state.latestVersion = null;
    this.state.releaseTitle = null;
    this.state.releaseNotes = null;
    this.state.publishedAt = null;
    this.state.assetName = null;
    this.state.size = null;
    this.state.progress = null;
  }

  async runCheck() {
    this.manifest = null;
    this.state.phase = 'checking';
    this.clearReleaseFields();
    this.state.checkedAt = null;
    this.state.error = null;
    this.state.installBlockedReason = null;
    this.emit();
    this.logState('checking latest stable release');
    try {
      const response = await this.transport.fetchBuffer(this.releaseApiUrl, {
        headers: this.apiHeaders('application/vnd.github+json'),
        timeoutMs: this.checkTimeoutMs,
        idleTimeoutMs: this.checkTimeoutMs,
        maxBytes: MAX_RELEASE_BYTES,
      });
      if (response.statusCode === 404) throw Object.assign(new Error('release source not found'), { code: 'SOURCE_NOT_FOUND' });
      if (response.statusCode === 403 || response.statusCode === 429) throw Object.assign(new Error('release rate limited'), { code: 'RATE_LIMITED' });
      if (response.statusCode !== 200) throw Object.assign(new Error('release HTTP error'), { code: 'CHECK_HTTP_ERROR' });
      let release;
      try { release = JSON.parse(response.body.toString('utf8')); } catch { throw new ReleaseValidationError('INVALID_RELEASE', 'Release JSON is invalid'); }
      const parsed = parseRelease(release, this.currentVersion, { maxAssetBytes: this.maxAssetBytes });
      if (!parsed.available) {
        this.state.phase = 'up-to-date';
        this.state.latestVersion = parsed.version;
        this.state.releaseTitle = parsed.title;
        this.state.releaseNotes = parsed.notes;
        this.state.publishedAt = parsed.publishedAt;
        this.state.assetName = null;
        this.state.size = null;
        this.state.progress = null;
        this.state.checkedAt = this.nowIso();
        this.state.error = null;
        this.state.installBlockedReason = null;
        this.emit();
        await this.persistCheckedAt();
        this.logState('check complete phase=up-to-date version=' + parsed.version);
        return this.publicState();
      }
      const manifest = parsed.manifest;
      const checksumResponse = await this.transport.fetchBuffer(manifest.checksumUrl, {
        headers: this.assetHeaders(),
        timeoutMs: this.checkTimeoutMs,
        idleTimeoutMs: this.checkTimeoutMs,
        maxBytes: MAX_CHECKSUM_BYTES,
      });
      if (checksumResponse.statusCode === 404) throw new ReleaseValidationError('NO_COMPATIBLE_ASSET', 'Checksum asset is unavailable');
      if (checksumResponse.statusCode !== 200) throw Object.assign(new Error('checksum HTTP error'), { code: 'CHECK_HTTP_ERROR' });
      let checksumText;
      try { checksumText = new TextDecoder('utf-8', { fatal: true }).decode(checksumResponse.body); } catch { throw new ReleaseValidationError('INVALID_CHECKSUM', 'Checksum file is not valid UTF-8'); }
      manifest.sha256 = parseChecksums(checksumText, manifest.assetName);
      this.manifest = manifest;
      this.state.phase = 'available';
      this.state.latestVersion = manifest.version;
      this.state.releaseTitle = manifest.title;
      this.state.releaseNotes = manifest.notes;
      this.state.publishedAt = manifest.publishedAt;
      this.state.assetName = manifest.assetName;
      this.state.size = manifest.size;
      this.state.progress = null;
      this.state.checkedAt = this.nowIso();
      this.state.error = null;
      this.state.installBlockedReason = null;
      this.emit();
      await this.persistCheckedAt();
      this.logState('check complete phase=available version=' + manifest.version + ' size=' + String(manifest.size));
      return this.publicState();
    } catch (error) {
      const mapped = checkErrorFrom(error);
      this.manifest = null;
      this.state.phase = 'error';
      this.clearReleaseFields();
      this.state.checkedAt = this.nowIso();
      this.state.error = { code: mapped.code, message: mapped.message, context: 'check', retryable: mapped.retryable };
      this.state.installBlockedReason = null;
      this.emit();
      await this.persistCheckedAt();
      this.logState('check failed code=' + mapped.code);
      return this.publicState();
    }
  }

  startAutoCheck() {
    if (this.autoStarted || this.disposed) return;
    this.autoStarted = true;
    const schedule = (delay) => {
      this.autoTimer = setTimeout(async () => {
        this.autoTimer = null;
        if (this.disposed) return;
        try {
          const phase = this.state.phase;
          const errorContext = this.state.error && this.state.error.context;
          if (['idle', 'up-to-date'].includes(phase) || (phase === 'error' && errorContext === 'check')) await this.check();
        } catch (error) {
          this.logState('automatic check failed code=' + String(error && error.code || 'unknown'));
        }
        if (!this.disposed) schedule(this.autoCheckIntervalMs);
      }, Math.max(0, delay));
      if (typeof this.autoTimer.unref === 'function') this.autoTimer.unref();
    };
    schedule(this.autoCheckDelayMs);
  }

  dispose() {
    this.disposed = true;
    if (this.autoTimer !== null) clearTimeout(this.autoTimer);
    this.autoTimer = null;
  }

  startDownload() {
    const phase = this.state.phase;
    if (this.downloadPromise !== null || ['downloading', 'verifying', 'ready', 'installing', 'checking'].includes(phase)) return Promise.resolve(this.publicState());
    const retryableError = phase === 'error' && this.state.error && ['download', 'verify'].includes(this.state.error.context);
    const manifest = this.manifest;
    if (!(phase === 'available' || retryableError) || manifest === null || typeof manifest.sha256 !== 'string') return Promise.resolve(this.publicState());
    this.cancelRequested = false;
    const controller = new AbortController();
    this.abortController = controller;
    this.state.phase = 'downloading';
    this.state.error = null;
    this.state.installBlockedReason = null;
    let resumeFrom = 0;
    try {
      const paths = resolveAssetPaths(this.updatesRoot, manifest.version, manifest.assetName);
      resumeFrom = this.partialBytesSync(paths, manifest.size);
    } catch { resumeFrom = 0; }
    const resumePercent = manifest.size > 0 ? Math.min(100, Math.round((resumeFrom / manifest.size) * 1000) / 10) : 0;
    this.state.progress = { received: resumeFrom, total: manifest.size, percent: resumePercent };
    this.emit();
    this.logState('download started version=' + manifest.version + ' size=' + String(manifest.size) + (resumeFrom > 0 ? ' resumeFrom=' + String(resumeFrom) : ''));
    const task = this.runDownload(manifest, controller);
    this.downloadPromise = task;
    task.finally(() => { if (this.downloadPromise === task) { this.downloadPromise = null; this.abortController = null; } }).catch(() => undefined);
    return Promise.resolve(this.publicState());
  }

  async cancelDownload() {
    if (!isActiveDownloadPhase(this.state.phase)) return this.getState();
    this.cancelRequested = true;
    try { this.abortController?.abort(); } catch {}
    if (this.downloadPromise !== null) await this.downloadPromise;
    return this.getState();
  }

  async ensureFreeSpace(dir, requiredBytes) {
    const statfs = this.fs.promises.statfs;
    if (typeof statfs !== 'function') return;
    let stats;
    try { stats = await statfs.call(this.fs.promises, dir); } catch (error) { if (error && ['ENOSYS', 'ENOTSUP'].includes(error.code)) return; throw error; }
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(available) && available < requiredBytes + this.freeSpaceMarginBytes) throw Object.assign(new Error('not enough disk space'), { code: 'INSUFFICIENT_DISK' });
  }

  partialBytesSync(paths, expectedBytes) {
    try {
      if (typeof this.fs.statSync !== 'function') return 0;
      const stat = this.fs.statSync(paths.partialPath);
      return stat.isFile() && stat.size > 0 && stat.size <= expectedBytes ? stat.size : 0;
    } catch { return 0; }
  }

  async partialBytes(paths, expectedBytes) {
    try {
      const stat = await this.fs.promises.stat(paths.partialPath);
      return stat.isFile() && stat.size > 0 && stat.size <= expectedBytes ? stat.size : 0;
    } catch { return 0; }
  }

  async writeChunk(handle, chunk, position) {
    let offset = 0;
    while (offset < chunk.length) {
      const result = await handle.write(chunk, offset, chunk.length - offset, position + offset);
      if (!result || !(result.bytesWritten > 0)) throw Object.assign(new Error('short write'), { code: 'DOWNLOAD_WRITE_FAILED' });
      offset += result.bytesWritten;
    }
  }

  async runDownload(manifest, controller) {
    let paths;
    let handle = null;
    let received = 0;
    let lastProgressAt = 0;
    let rangeStart = 0;
    try {
      paths = resolveAssetPaths(this.updatesRoot, manifest.version, manifest.assetName);
      await this.fs.promises.mkdir(paths.dir, { recursive: true });
      await this.fs.promises.rm(paths.finalPath, { force: true });
      const existing = await this.partialBytes(paths, manifest.size);
      if (existing === 0) await this.fs.promises.rm(paths.partialPath, { force: true });
      received = existing;
      rangeStart = existing;
      await this.ensureFreeSpace(paths.dir, Math.max(0, manifest.size - existing));
      const emitProgress = (force) => {
        const current = this.now();
        if (!force && current - lastProgressAt < this.progressIntervalMs) return;
        lastProgressAt = current;
        const percent = manifest.size > 0 ? Math.min(100, Math.round((received / manifest.size) * 1000) / 10) : 0;
        this.state.progress = { received, total: manifest.size, percent };
        this.emit();
      };
      if (received !== manifest.size) {
        handle = await this.fs.promises.open(paths.partialPath, existing > 0 ? 'r+' : 'w+');
        const headers = this.assetHeaders();
        if (rangeStart > 0) headers.Range = 'bytes=' + String(rangeStart) + '-';
        const onResponse = async (response) => {
          const statusCode = response && Number(response.statusCode);
          if (statusCode === 200 && rangeStart > 0) {
            await handle.truncate(0);
            received = 0;
            emitProgress(true);
            return;
          }
          if (statusCode === 206) {
            const rawHeader = response.headers ? response.headers['content-range'] : undefined;
            const contentRange = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
            if (typeof contentRange === 'string' && contentRange.trim() !== '') {
              const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim());
              if (!match || Number(match[1]) !== rangeStart || (match[3] !== '*' && Number(match[3]) !== manifest.size)) {
                throw Object.assign(new Error('unexpected content range'), { code: 'RANGE_MISMATCH' });
              }
            }
            return;
          }
          if (statusCode !== 200) throw Object.assign(new Error('unexpected download status'), { code: 'DOWNLOAD_FAILED' });
        };
        const response = await this.transport.download(manifest.downloadUrl, {
          headers,
          signal: controller.signal,
          timeoutMs: this.downloadHeadersTimeoutMs,
          idleTimeoutMs: this.downloadIdleTimeoutMs,
          maxBytes: manifest.size,
          expectedBytes: manifest.size,
          rangeStart,
          onResponse,
          onChunk: async (chunk) => {
            if (this.cancelRequested) throw abortError();
            if (received + chunk.length > manifest.size) throw Object.assign(new Error('download exceeds expected size'), { code: 'RESPONSE_TOO_LARGE' });
            await this.writeChunk(handle, chunk, received);
            received += chunk.length;
            emitProgress(false);
          },
        });
        if (this.cancelRequested) throw abortError();
        if (response.statusCode !== 200 && response.statusCode !== 206) {
          const error = Object.assign(new Error('asset HTTP error'), { code: 'DOWNLOAD_FAILED', statusCode: response.statusCode });
          if (response.statusCode === 416) error.discardPartial = true;
          throw error;
        }
        emitProgress(true);
        await handle.truncate(received);
        await handle.sync();
        await handle.close();
        handle = null;
      }
      this.state.phase = 'verifying';
      this.state.progress = { received, total: manifest.size, percent: manifest.size > 0 ? Math.min(100, Math.round((received / manifest.size) * 1000) / 10) : 0 };
      this.emit();
      this.logState('download transfer complete bytes=' + String(received) + ' verifying');
      if (received !== manifest.size) throw new VerifyFailure('SIZE_MISMATCH', 'Downloaded size mismatch');
      await this.verifyReadyFile(paths.partialPath, manifest);
      if (this.cancelRequested) throw abortError();
      await this.fs.promises.rename(paths.partialPath, paths.finalPath);
      if (this.cancelRequested) throw abortError();
      this.state.phase = 'ready';
      this.state.progress = null;
      this.state.error = null;
      this.state.installBlockedReason = null;
      this.emit();
      this.logState('download verified phase=ready version=' + manifest.version);
      await this.refreshBusy();
    } catch (error) {
      if (handle !== null) { try { await handle.close(); } catch {} handle = null; }
      const code = error && error.code;
      const cancelled = this.cancelRequested || (error && error.name === 'AbortError');
      const verifyFailure = error instanceof VerifyFailure || code === 'SIZE_MISMATCH' || code === 'RESPONSE_TOO_LARGE' || code === 'HASH_MISMATCH';
      const discardPartial = verifyFailure || code === 'RANGE_MISMATCH' || Boolean(error && error.discardPartial) || received === 0;
      if (paths !== undefined && discardPartial) { try { await this.fs.promises.rm(paths.partialPath, { force: true }); } catch (cleanupError) { this.log('updater: partial cleanup failed code=' + String(cleanupError && cleanupError.code || 'unknown')); } }
      if (cancelled) {
        if (['downloading', 'verifying'].includes(this.state.phase)) {
          this.state.phase = 'available';
          this.state.progress = null;
          this.state.error = null;
          this.state.installBlockedReason = null;
          this.emit();
        }
        this.logState(received > 0 ? 'download cancelled partialKept=' + String(received) : 'download cancelled');
        return;
      }
      if (verifyFailure) {
        const verifyCode = error instanceof VerifyFailure ? error.code : 'SIZE_MISMATCH';
        this.state.phase = 'error';
        this.state.progress = null;
        this.state.installBlockedReason = null;
        this.state.error = { code: verifyCode, message: '校验失败：安装包完整性校验未通过，请重新下载', context: 'verify', retryable: true };
        this.emit();
        this.logState('verification failed code=' + verifyCode);
        return;
      }
      const mapped = downloadErrorFrom(error);
      this.state.phase = 'error';
      this.state.progress = null;
      this.state.installBlockedReason = null;
      this.state.error = { code: mapped.code, message: mapped.message, context: 'download', retryable: mapped.retryable };
      this.emit();
      this.logState('download failed code=' + mapped.code + (received > 0 ? ' partialKept=' + String(received) : ''));
    }
  }

  async verifyReadyFile(filePath, manifest) {
    let stat;
    try { stat = await this.fs.promises.stat(filePath); } catch { throw new VerifyFailure('FILE_UNAVAILABLE', 'Update file is missing'); }
    if (!stat.isFile() || stat.size !== manifest.size) throw new VerifyFailure('SIZE_MISMATCH', 'Update file size changed');
    const hash = crypto.createHash('sha256');
    try {
      for await (const chunk of this.fs.createReadStream(filePath)) hash.update(chunk);
    } catch { throw new VerifyFailure('FILE_UNAVAILABLE', 'Update file could not be read'); }
    if (!sha256Matches(hash.digest(), manifest.sha256)) throw new VerifyFailure('HASH_MISMATCH', 'Update file digest changed');
  }

  installArguments() {
    return ['/S', '--wait-pid=' + String(this.processPid), '--status-file=' + this.statusFile, '--relaunch-temp=' + this.relaunchTemp];
  }

  waitForSpawn(child) {
    return new Promise((resolve, reject) => {
      if (!child || typeof child.once !== 'function') { reject(new Error('Invalid update helper process')); return; }
      let settled = false;
      let timer = null;
      const cleanup = () => { if (timer !== null) clearTimeout(timer); timer = null; child.removeListener('spawn', onSpawn); child.removeListener('error', onError); };
      const onSpawn = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { child.unref?.(); } catch {}
        try { child.on?.('error', () => undefined); } catch {}
        resolve();
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error('Update helper spawn failed'));
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error('Update helper spawn timed out'), { code: 'SPAWN_TIMEOUT' }));
      }, this.spawnConfirmTimeoutMs);
    });
  }

  async install(confirmed) {
    if (confirmed !== undefined && confirmed !== true) return { ok: false, code: 'NOT_CONFIRMED', message: '请先确认安装更新' };
    if (this.state.phase !== 'ready' || this.manifest === null || typeof this.manifest.sha256 !== 'string') {
      return { ok: false, code: 'NOT_READY', message: '更新尚未准备就绪' };
    }
    const manifest = this.manifest;
    if (this.state.error && this.state.error.context === 'install') { this.state.error = null; this.emit(); }
    const firstCheck = await this.refreshBusy();
    if (firstCheck.blocked) return { ok: false, code: firstCheck.code, message: firstCheck.message };
    const paths = resolveAssetPaths(this.updatesRoot, manifest.version, manifest.assetName);
    try {
      await this.verifyReadyFile(paths.finalPath, manifest);
    } catch (error) {
      try { await this.fs.promises.rm(paths.finalPath, { force: true }); } catch {}
      const code = error instanceof VerifyFailure ? error.code : 'VERIFY_FAILED';
      const message = '校验失败：安装包已损坏，请重新下载';
      this.state.phase = 'error';
      this.state.progress = null;
      this.state.installBlockedReason = null;
      this.state.error = { code, message, context: 'verify', retryable: true };
      this.emit();
      this.logState('pre-install verification failed code=' + code);
      return { ok: false, code, message };
    }
    const secondCheck = await this.refreshBusy();
    if (secondCheck.blocked) return { ok: false, code: secondCheck.code, message: secondCheck.message };
    let child;
    try {
      this.fs.mkdirSync(this.relaunchTemp, { recursive: true });
      child = this.spawnImpl(paths.finalPath, this.installArguments(), { detached: true, stdio: 'ignore', windowsHide: true, shell: false });
      await this.waitForSpawn(child);
    } catch (error) {
      const code = 'INSTALL_SPAWN_FAILED';
      const message = '启动更新程序失败，请重试';
      this.state.error = { code, message, context: 'install', retryable: true };
      this.state.progress = null;
      this.emit();
      this.logState('install spawn failed code=' + String(error && error.code || 'unknown'));
      return { ok: false, code, message };
    }
    this.state.phase = 'installing';
    this.state.progress = null;
    this.state.error = null;
    this.state.installBlockedReason = null;
    this.emit();
    this.logState('install helper started version=' + manifest.version);
    setTimeout(() => {
      try { this.exitApp(); } catch (error) { this.logState('quit after install failed code=' + String(error && error.code || 'unknown')); }
    }, Math.max(0, this.installExitDelayMs));
    return { ok: true };
  }
}

module.exports = { UpdateManager, createEmptyState, cloneState, sha256Matches, checkErrorFrom, downloadErrorFrom, VerifyFailure, DAY_MS };
