'use strict';

const http = require('node:http');
const https = require('node:https');

const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'paused', 'stopping']);
const MAX_JSON_BYTES = 2 * 1024 * 1024;

function readinessError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
    if (client === null) { reject(readinessError('READINESS_UNAVAILABLE', 'Unsupported backend URL')); return; }
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    let req;
    try { req = client.get(url, { headers: { Accept: 'application/json' }, agent: false }); } catch (error) { finish(error); return; }
    timer = setTimeout(() => { const error = readinessError('READINESS_TIMEOUT', 'Backend readiness timed out'); finish(error); try { req.destroy(error); } catch {} }, timeoutMs);
    req.on('error', (error) => finish(error));
    req.on('response', (res) => {
      const status = Number(res.statusCode ?? 0);
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_JSON_BYTES) { const error = readinessError('READINESS_UNAVAILABLE', 'Backend readiness response too large'); finish(error); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('error', (error) => finish(error));
      res.on('end', () => {
        if (status < 200 || status >= 300) { finish(readinessError('READINESS_UNAVAILABLE', 'Backend readiness endpoint unavailable')); return; }
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(readinessError('READINESS_UNAVAILABLE', 'Backend readiness response was invalid')); }
      });
    });
  });
}

/** Read-only local backend readiness probe: fail closed on transport/schema errors; never stops or controls tasks. */
async function probeBackendReadiness(baseUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2500;
  let base;
  try { base = new URL(String(baseUrl)); } catch { throw readinessError('READINESS_UNAVAILABLE', 'Backend is not ready'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username !== '' || base.password !== '') {
    throw readinessError('READINESS_UNAVAILABLE', 'Invalid backend URL');
  }
  const endpoint = (pathname) => new URL(pathname, base);
  let resident, simRuns, runs, health;
  try {
    [resident, simRuns, runs, health] = await Promise.all([
      getJson(endpoint('/api/resident/active'), timeoutMs),
      getJson(endpoint('/api/sim/runs?limit=100'), timeoutMs),
      getJson(endpoint('/api/runs?limit=200'), timeoutMs),
      getJson(endpoint('/api/health'), timeoutMs),
    ]);
  } catch (error) {
    if (error && error.code === 'READINESS_TIMEOUT') throw error;
    throw readinessError('READINESS_UNAVAILABLE', 'Backend readiness could not be determined');
  }
  if (resident === null || typeof resident !== 'object' || Array.isArray(resident)) throw readinessError('READINESS_UNAVAILABLE', 'Invalid resident readiness response');
  if (!simRuns || !Array.isArray(simRuns.runs) || !runs || !Array.isArray(runs.runs) || !health || typeof health !== 'object') {
    throw readinessError('READINESS_UNAVAILABLE', 'Invalid run readiness response');
  }
  const reasons = [];
  if (resident.run !== null && resident.run !== undefined) {
    const status = typeof resident.run === 'object' ? resident.run.status : undefined;
    if (status === undefined || ACTIVE_RUN_STATUSES.has(status)) reasons.push('resident');
  }
  if (simRuns.runs.some((run) => run && ACTIVE_RUN_STATUSES.has(run.status))) reasons.push('simulation');
  if (runs.runs.some((run) => run && ACTIVE_RUN_STATUSES.has(run.status))) reasons.push('runs');
  const pool = health.worker && health.worker.result && health.worker.result.pool;
  if (!pool || typeof pool !== 'object') throw readinessError('READINESS_UNAVAILABLE', 'Invalid worker readiness response');
  const active = Number(pool.active ?? 0);
  const waiting = Number(pool.waiting ?? 0);
  if (!Number.isFinite(active) || !Number.isFinite(waiting)) throw readinessError('READINESS_UNAVAILABLE', 'Invalid worker pool state');
  if (active > 0 || waiting > 0) reasons.push('worker');
  return { busy: reasons.length > 0, reasons };
}

module.exports = { ACTIVE_RUN_STATUSES, probeBackendReadiness };
