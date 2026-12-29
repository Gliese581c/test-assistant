'use strict';

const https = require('node:https');

const DEFAULT_ALLOWED_HOSTS = Object.freeze([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function transportError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function discardResponse(res, req) {
  try { res.on('error', () => undefined); } catch {}
  try { res.destroy(); } catch {}
  try { req?.destroy(); } catch {}
}

/**
 * HTTPS-only transport with explicit redirect, header/idle timeout, size and abort limits.
 * Production uses Node https with normal certificate verification. allowHttp/request injection exist for local tests only.
 */
function createTransport(options = {}) {
  const allowHttp = options.allowHttp === true;
  const requestImpl = typeof options.request === 'function' ? options.request : https.request.bind(https);
  const allowedHosts = new Set((options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS).map((host) => String(host).toLowerCase()));
  const maxRedirects = Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0 ? options.maxRedirects : 5;

  function validateUrl(raw) {
    let url;
    try { url = raw instanceof URL ? new URL(raw.href) : new URL(String(raw)); } catch { throw transportError('UNSAFE_URL', 'Invalid update URL'); }
    const allowedProtocol = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
    if (!allowedProtocol) throw transportError('UNSAFE_URL', 'Only HTTPS update URLs are allowed');
    if (url.username !== '' || url.password !== '') throw transportError('UNSAFE_URL', 'Update URL must not contain credentials');
    if (url.protocol === 'https:' && url.port !== '' && url.port !== '443') throw transportError('UNSAFE_URL', 'Unexpected HTTPS port');
    const host = url.hostname.toLowerCase();
    if (!allowedHosts.has(host)) throw transportError('UNSAFE_URL', 'Update host is not allowed');
    return url;
  }

  function openOnce(url, requestOptions) {
    return new Promise((resolve, reject) => {
      const { headers = {}, signal, timeoutMs = 15000 } = requestOptions;
      let req;
      try {
        req = requestImpl(url, { method: 'GET', headers, agent: false });
      } catch (error) { reject(error); return; }
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { req.destroy(); } catch {}
        reject(error);
      };
      const onAbort = () => fail(abortError());
      if (signal?.aborted) { fail(abortError()); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => fail(transportError('TIMEOUT', 'Update request timed out')), timeoutMs);
      req.on('error', (error) => { if (!settled) fail(error); });
      req.on('response', (res) => {
        if (settled) { discardResponse(res, req); return; }
        settled = true;
        cleanup();
        resolve({ res, req });
      });
      try { req.end(); } catch (error) { fail(error); }
    });
  }

  function consume(res, req, consumeOptions) {
    const { signal, idleTimeoutMs = 30000, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, expectedBytes, onChunk } = consumeOptions;
    return new Promise((resolve, reject) => {
      let done = false;
      let bytes = 0;
      let idleTimer = null;
      const cleanup = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (error) => {
        if (done) return;
        done = true;
        cleanup();
        if (error) {
          try { res.on('error', () => undefined); } catch {}
          try { res.destroy(); } catch {}
          try { req?.destroy(); } catch {}
          reject(error);
        } else {
          resolve(bytes);
        }
      };
      const onAbort = () => finish(abortError());
      const armIdle = () => {
        if (idleTimer !== null) clearTimeout(idleTimer);
        if (!(idleTimeoutMs > 0)) return;
        idleTimer = setTimeout(() => finish(transportError('IDLE_TIMEOUT', 'Update response became idle')), idleTimeoutMs);
      };
      if (signal?.aborted) { finish(abortError()); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      const headers = res.headers ?? {};
      const rawLength = headers['content-length'];
      if (expectedBytes !== undefined && expectedBytes !== null && rawLength !== undefined) {
        const length = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
        if (!Number.isFinite(length) || length !== expectedBytes) { finish(transportError('SIZE_MISMATCH', 'Response size does not match expected size')); return; }
      }
      res.on('error', (error) => finish(error));
      res.on('aborted', () => finish(transportError('ECONNRESET', 'Response was aborted')));
      res.on('data', (chunk) => {
        if (done) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > maxBytes) { finish(transportError('RESPONSE_TOO_LARGE', 'Response exceeds allowed size')); return; }
        if (typeof onChunk === 'function') {
          clearTimeout(idleTimer);
          idleTimer = null;
          res.pause();
          Promise.resolve().then(() => onChunk(buffer)).then(() => {
            if (done) return;
            armIdle();
            res.resume();
          }, (error) => finish(error instanceof Error ? error : new Error(String(error))));
        } else {
          armIdle();
        }
      });
      res.on('end', () => finish(null));
      armIdle();
    });
  }

  function withoutSensitiveHeaders(headers) {
    const copy = { ...(headers ?? {}) };
    for (const key of Object.keys(copy)) {
      if (['authorization', 'proxy-authorization', 'cookie', 'host'].includes(key.toLowerCase())) delete copy[key];
    }
    return copy;
  }

  async function follow(rawUrl, requestOptions, mode) {
    let url = validateUrl(rawUrl);
    let headers = withoutSensitiveHeaders(requestOptions.headers);
    let redirects = 0;
    for (;;) {
      const { res, req } = await openOnce(url, { ...requestOptions, headers });
      const statusCode = Number(res.statusCode ?? 0);
      if (REDIRECT_STATUSES.has(statusCode)) {
        const location = res.headers?.location;
        discardResponse(res, req);
        if (typeof location !== 'string' || location === '') throw transportError('BAD_REDIRECT', 'Update redirect is missing a location');
        if (redirects >= maxRedirects) throw transportError('REDIRECT_LIMIT', 'Too many update redirects');
        redirects += 1;
        let next;
        try { next = new URL(location, url); } catch { throw transportError('UNSAFE_URL', 'Invalid update redirect URL'); }
        url = validateUrl(next);
        continue;
      }
      if (statusCode < 200 || statusCode >= 300) {
        discardResponse(res, req);
        return { statusCode, headers: res.headers ?? {}, bytes: 0, body: Buffer.alloc(0) };
      }
      const responseHeaders = res.headers ?? {};
      if (mode === 'download' && typeof requestOptions.onResponse === 'function') {
        try {
          await requestOptions.onResponse({ statusCode, headers: responseHeaders });
        } catch (error) {
          discardResponse(res, req);
          throw error;
        }
      }
      let expectedBytes = mode === 'download' ? requestOptions.expectedBytes : undefined;
      if (mode === 'download' && statusCode === 206 && expectedBytes !== undefined && expectedBytes !== null) {
        const rangeStart = Number.isInteger(requestOptions.rangeStart) && requestOptions.rangeStart > 0 ? requestOptions.rangeStart : 0;
        if (rangeStart > 0) expectedBytes = expectedBytes - rangeStart;
      }
      const maxBytes = mode === 'buffer' ? (requestOptions.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES) : (requestOptions.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
      const common = {
        signal: requestOptions.signal,
        idleTimeoutMs: requestOptions.idleTimeoutMs,
        maxBytes,
        expectedBytes,
      };
      if (mode === 'buffer') {
        const chunks = [];
        let size = 0;
        const cap = maxBytes;
        const total = await consume(res, req, {
          ...common,
          maxBytes: cap,
          onChunk: (chunk) => { chunks.push(chunk); size += chunk.length; },
        });
        return { statusCode, headers: res.headers ?? {}, bytes: total, body: Buffer.concat(chunks, size) };
      }
      const total = await consume(res, req, { ...common, onChunk: requestOptions.onChunk });
      return { statusCode, headers: responseHeaders, bytes: total };
    }
  }

  return {
    validateUrl,
    fetchBuffer(url, requestOptions = {}) { return follow(url, requestOptions, 'buffer'); },
    download(url, requestOptions = {}) { return follow(url, requestOptions, 'download'); },
  };
}

module.exports = { DEFAULT_ALLOWED_HOSTS, transportError, abortError, createTransport };
