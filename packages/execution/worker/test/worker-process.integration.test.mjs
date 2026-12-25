import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../../browser-core/src/index.ts';

const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

let chromeSkipReason = null;
try {
  findChrome();
} catch (error) {
  chromeSkipReason = 'Chrome/Chromium not installed: ' + (error instanceof Error ? error.message : String(error));
}

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

function isResponseEnvelope(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (typeof value.ok !== 'boolean' || !('id' in value)) return false;
  const id = value.id;
  if (!(id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)))) return false;
  if (value.ok) return 'result' in value;
  return typeof value.error === 'object' && value.error !== null
    && typeof value.error.code === 'string' && typeof value.error.message === 'string';
}

function startWorker(env) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'packages/execution/worker/src/main.ts'],
    { cwd: repoRoot, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let buffer = '';
  let stderr = '';
  let nextId = 1;
  let exitInfo = null;
  let resolveExit = () => undefined;
  const exited = new Promise((resolvePromise) => { resolveExit = resolvePromise; });
  const pending = new Map();
  const rawWaiters = [];
  const problems = [];
  const notifications = [];

  const failAll = (reason) => {
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
    for (const waiter of rawWaiters.splice(0)) waiter.reject(new Error(reason));
  };

  child.stderr.on('data', (chunk) => { stderr += chunk; });

  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line === '') {
        problems.push('empty stdout line');
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        problems.push('non-JSON stdout line: ' + JSON.stringify(line));
        continue;
      }
      if (typeof message.method === 'string' && !('id' in message)) {
        notifications.push(message);
        continue;
      }
      if (!isResponseEnvelope(message)) {
        problems.push('unexpected stdout message: ' + line);
        continue;
      }
      if (message.id !== null && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        entry.resolve(message);
        continue;
      }
      const waiterIndex = rawWaiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = rawWaiters.splice(waiterIndex, 1);
        waiter.resolve(message);
        continue;
      }
      problems.push('unexpected or duplicate response: ' + line);
    }
  });

  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    failAll('worker exited before replying (code ' + String(code) + ', signal ' + String(signal) + '): ' + stderr);
    resolveExit(exitInfo);
  });
  child.once('error', (error) => {
    failAll('failed to spawn worker: ' + error.message);
    if (exitInfo === null) {
      exitInfo = { code: null, signal: null };
      resolveExit(exitInfo);
    }
  });

  const waitForExit = async (timeoutMs) => {
    if (exitInfo !== null) return exitInfo;
    let timer;
    const timeout = new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(null), timeoutMs);
    });
    const result = await Promise.race([exited, timeout]);
    clearTimeout(timer);
    return result;
  };

  return {
    get pid() { return child.pid; },
    get stderr() { return stderr; },
    get notifications() { return notifications; },
    problems: () => [...problems],
    waitForExit,
    waitForResponse(predicate, timeoutMs = 10000) {
      return new Promise((resolveWaiter, rejectWaiter) => {
        let timer;
        const waiter = {
          predicate,
          resolve(message) { clearTimeout(timer); resolveWaiter(message); },
          reject(error) { clearTimeout(timer); rejectWaiter(error); },
        };
        rawWaiters.push(waiter);
        timer = setTimeout(() => {
          const index = rawWaiters.indexOf(waiter);
          if (index >= 0) rawWaiters.splice(index, 1);
          rejectWaiter(new Error('timed out waiting for matching response; stderr: ' + stderr));
        }, timeoutMs);
      });
    },
    sendRaw(line) { child.stdin.write(line + '\n'); },
    request(method, params, options = {}) {
      const timeoutMs = options.timeoutMs ?? 60000;
      const requestId = options.id ?? 'req-' + String(nextId++);
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          rejectRequest(new Error('RPC timeout after ' + String(timeoutMs) + 'ms for ' + method + '; stderr: ' + stderr));
        }, timeoutMs);
        pending.set(requestId, {
          timer,
          resolve(message) { clearTimeout(timer); resolveRequest(message); },
          reject(error) { clearTimeout(timer); rejectRequest(error); },
        });
        const payload = params === undefined ? { id: requestId, method } : { id: requestId, method, params };
        child.stdin.write(JSON.stringify(payload) + '\n', (error) => {
          if (error === null || error === undefined) return;
          const entry = pending.get(requestId);
          if (entry !== undefined) {
            pending.delete(requestId);
            entry.reject(error);
          }
        });
      });
    },
    async endInputAndWait(timeoutMs) {
      if (!child.stdin.writableEnded) child.stdin.end();
      return await waitForExit(timeoutMs);
    },
    async close() {
      if (exitInfo !== null) return exitInfo;
      if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end();
      let result = await waitForExit(10000);
      if (result === null) {
        child.kill();
        result = await waitForExit(3000);
      }
      return result;
    },
  };
}

async function startPageServer() {
  const html = [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>Worker RPC Integration</title></head>',
    '<body><h1>Worker integration</h1>',
    '<input id="name" aria-label="Name">',
    '<button id="go">Go</button>',
    '<div id="out">idle</div>',
    '<script>',
    'document.getElementById("go").addEventListener("click", () => {',
    '  document.getElementById("out").textContent = document.getElementById("name").value || "clicked";',
    '});',
    '</script></body></html>',
  ].join('');
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  return { server, origin: 'http://127.0.0.1:' + String(address.port) + '/' };
}

async function stopPageServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolveClose) => server.close(() => resolveClose()));
}

test('worker process drives real headless Chrome sessions over line-delimited JSON-RPC', { skip: chromeSkipReason === null ? false : chromeSkipReason, timeout: 180000 }, async () => {
  const artifactBase = mkdtempSync(join(tmpdir(), 'test-assistant-worker-rpc-'));
  const { server, origin } = await startPageServer();
  const client = startWorker({ TEST_ASSISTANT_MAX_BROWSERS: '2', TEST_ASSISTANT_ARTIFACT_DIR: artifactBase });
  try {
    const ping = await client.request('ping', {});
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.equal(ping.result.protocolVersion, 1);
    assert.equal(ping.result.pid, client.pid);
    assert.deepEqual(ping.result.pool, { maxSessions: 2, active: 0, waiting: 0, sessions: [] });

    const initialStatus = await client.request('pool.status', {});
    assert.deepEqual(initialStatus.result, { maxSessions: 2, active: 0, waiting: 0, sessions: [] });

    const allowed = { allowedDomains: ['http://127.0.0.1:*'] };
    const opened1 = await client.request('session.open', { policy: allowed });
    assert.equal(opened1.ok, true, JSON.stringify(opened1));
    assert.deepEqual(opened1.result, { sessionId: 'session-1', headless: true, artifactDir: join(artifactBase, 'session-1') });
    assert.equal(existsSync(opened1.result.artifactDir), true);
    const opened2 = await client.request('session.open', { policy: allowed });
    assert.equal(opened2.ok, true, JSON.stringify(opened2));
    assert.deepEqual(opened2.result, { sessionId: 'session-2', headless: true, artifactDir: join(artifactBase, 'session-2') });

    const statusOpen = await client.request('pool.status', {});
    assert.equal(statusOpen.result.active, 2);
    assert.equal(statusOpen.result.waiting, 0);
    assert.deepEqual(statusOpen.result.sessions.map((session) => session.sessionId), ['session-1', 'session-2']);
    for (const session of statusOpen.result.sessions) {
      assert.equal(typeof session.createdAt, 'string');
      assert.equal(Number.isNaN(Date.parse(session.createdAt)), false);
      assert.equal('url' in session, false);
    }

    const first = await client.request('repl.eval', {
      sessionId: 'session-1',
      code: 'const counter: number = 41; const bump = (n: number) => n + 1; console.log("cell-log"); counter',
    });
    assert.equal(first.ok, true);
    assert.equal(first.result.ok, true, first.result.error);
    assert.equal(first.result.value, 41);
    assert.match(first.result.output, /cell-log/);
    assert.equal(typeof first.result.durationMs, 'number');
    assert.deepEqual(Object.keys(first.result).sort(), ['durationMs', 'ok', 'output', 'value']);
    const second = await client.request('repl.eval', { sessionId: 'session-1', code: 'bump(counter)' });
    assert.equal(second.result.ok, true, second.result.error);
    assert.equal(second.result.value, 42);

    const browserCode = [
      'const location = await browser.goto(' + JSON.stringify(origin) + ');',
      'const title = await browser.title();',
      'const filled = await browser.fill("#name", "Ada Lovelace");',
      'const clicked = await browser.click("#go");',
      'const observed = await browser.observe({ includeScreenshot: false });',
      'const shot = await browser.screenshot();',
      'const text = await browser.text("#out");',
      '({ location, title, filled, clicked, observed, shot, text });',
    ].join('\n');
    const driven = await client.request('repl.eval', { sessionId: 'session-1', code: browserCode });
    assert.equal(driven.ok, true, JSON.stringify(driven));
    assert.equal(driven.result.ok, true, driven.result.error);
    const page = driven.result.value;
    assert.equal(page.location.url, origin);
    assert.equal(page.title, 'Worker RPC Integration');
    assert.equal(page.filled, true);
    assert.equal(page.clicked, true);
    assert.equal(page.text, 'Ada Lovelace');
    assert.equal(page.observed.url, origin);
    assert.equal(page.observed.title, 'Worker RPC Integration');
    assert.equal(page.observed.ax.some((node) => node.role === 'heading' && node.name.includes('Worker integration')), true);
    assert.equal(page.observed.ax.some((node) => node.role === 'button' && node.name === 'Go'), true);
    assert.equal(page.shot.bytes > 0, true);
    assert.equal(page.shot.path.startsWith(opened1.result.artifactDir), true);
    assert.equal(existsSync(page.shot.path), true);
    const png = readFileSync(page.shot.path);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const statusAfterGoto = await client.request('pool.status', {});
    const session1Summary = statusAfterGoto.result.sessions.find((session) => session.sessionId === 'session-1');
    assert.notEqual(session1Summary, undefined);
    assert.equal(session1Summary.url, origin);

    const denied = await client.request('repl.eval', { sessionId: 'session-2', code: 'await browser.goto("http://example.invalid/")' });
    assert.equal(denied.ok, true);
    assert.equal(denied.result.ok, false);
    assert.match(denied.result.error ?? '', /domain not-allowed/);

    let thirdSettled = false;
    const thirdPromise = client.request('session.open', { policy: allowed });
    void thirdPromise.then(() => { thirdSettled = true; }, () => { thirdSettled = true; });
    await delay(250);
    assert.equal(thirdSettled, false);
    const queuedStatus = await client.request('pool.status', {});
    assert.equal(queuedStatus.result.active, 2);
    assert.equal(queuedStatus.result.waiting, 1);
    const pingWhileQueued = await client.request('ping', {});
    assert.equal(pingWhileQueued.ok, true);
    assert.equal(pingWhileQueued.result.pool.waiting, 1);

    const closed1 = await client.request('session.close', { sessionId: 'session-1' });
    assert.equal(closed1.ok, true);
    assert.deepEqual(closed1.result, { closed: true });
    const opened3 = await thirdPromise;
    assert.equal(opened3.ok, true, JSON.stringify(opened3));
    assert.deepEqual(opened3.result, { sessionId: 'session-3', headless: true, artifactDir: join(artifactBase, 'session-3') });
    const statusAfterQueue = await client.request('pool.status', {});
    assert.equal(statusAfterQueue.result.active, 2);
    assert.equal(statusAfterQueue.result.waiting, 0);
    assert.deepEqual(statusAfterQueue.result.sessions.map((session) => session.sessionId).sort(), ['session-2', 'session-3']);

    const closedAgain = await client.request('session.close', { sessionId: 'session-1' });
    assert.equal(closedAgain.ok, true);
    assert.deepEqual(closedAgain.result, { closed: true });
    const missingClose = await client.request('session.close', { sessionId: 'session-404' });
    assert.equal(missingClose.ok, false);
    assert.equal(missingClose.error.code, 'SESSION_NOT_FOUND');
    const closed3 = await client.request('session.close', { sessionId: 'session-3' });
    assert.deepEqual(closed3.result, { closed: true });

    let slowSettled = false;
    const slowPromise = client.request('repl.eval', {
      sessionId: 'session-2',
      code: 'await new Promise((resolve) => setTimeout(resolve, 15000)); "late"',
    });
    void slowPromise.then(() => { slowSettled = true; }, () => { slowSettled = true; });
    await delay(150);
    const pingStart = Date.now();
    const pingDuringEval = await client.request('ping', {});
    const pingLatency = Date.now() - pingStart;
    assert.equal(pingDuringEval.ok, true);
    assert.equal(pingDuringEval.result.pool.active, 1);
    assert.equal(pingLatency < 3000, true, 'ping took ' + String(pingLatency) + 'ms while a REPL cell was awaiting');
    const statusDuringEval = await client.request('pool.status', {});
    assert.equal(statusDuringEval.ok, true);
    assert.equal(statusDuringEval.result.active, 1);
    const openDuringEval = await client.request('session.open', { policy: allowed });
    assert.equal(openDuringEval.ok, true, JSON.stringify(openDuringEval));
    assert.deepEqual(openDuringEval.result, { sessionId: 'session-4', headless: true, artifactDir: join(artifactBase, 'session-4') });
    assert.equal(slowSettled, false);

    const cancelled = await client.request('repl.cancel', { sessionId: 'session-2', reason: 'integration cancel' });
    assert.equal(cancelled.ok, true);
    assert.deepEqual(cancelled.result, { cancelled: true });
    const slowResult = await slowPromise;
    assert.equal(slowResult.ok, true);
    assert.equal(slowResult.result.ok, false);
    assert.match(slowResult.result.error ?? '', /integration cancel/);
    const afterCancel = await client.request('repl.eval', { sessionId: 'session-2', code: '1 + 1' });
    assert.equal(afterCancel.result.ok, false);
    assert.match(afterCancel.result.error ?? '', /integration cancel/);
    const afterReset = await client.request('repl.eval', { sessionId: 'session-2', code: 'typeof browser', reset: true });
    assert.equal(afterReset.result.ok, true, afterReset.result.error);
    assert.equal(afterReset.result.value, 'object');

    const unknownMethod = await client.request('does.not.exist', {});
    assert.equal(unknownMethod.ok, false);
    assert.equal(unknownMethod.error.code, 'METHOD_NOT_FOUND');
    assert.match(unknownMethod.error.message, /does\.not\.exist/);
    const badPolicy = await client.request('session.open', { policy: { allowedDomains: '127.0.0.1' } });
    assert.equal(badPolicy.ok, false);
    assert.equal(badPolicy.error.code, 'INVALID_PARAMS');
    const badPolicyEntry = await client.request('session.open', { policy: { prohibitedDomains: ['ok', 3] } });
    assert.equal(badPolicyEntry.error.code, 'INVALID_PARAMS');
    const statusAfterBadOpen = await client.request('pool.status', {});
    assert.equal(statusAfterBadOpen.result.active, 2);
    assert.equal(statusAfterBadOpen.result.waiting, 0);
    const badCode = await client.request('repl.eval', { sessionId: 'session-2' });
    assert.equal(badCode.ok, false);
    assert.equal(badCode.error.code, 'INVALID_PARAMS');
    const badReset = await client.request('repl.eval', { sessionId: 'session-2', code: '1', reset: 'yes' });
    assert.equal(badReset.error.code, 'INVALID_PARAMS');
    const badParams = await client.request('ping', []);
    assert.equal(badParams.ok, false);
    assert.equal(badParams.error.code, 'INVALID_PARAMS');
    const missingSession = await client.request('repl.eval', { sessionId: 'session-404', code: '1' });
    assert.equal(missingSession.ok, false);
    assert.equal(missingSession.error.code, 'SESSION_NOT_FOUND');
    const missingCancel = await client.request('repl.cancel', { sessionId: 'session-404' });
    assert.equal(missingCancel.error.code, 'SESSION_NOT_FOUND');

    const invalidJsonWaiter = client.waitForResponse((message) => message.id === null && message.ok === false);
    client.sendRaw('{not valid json');
    const invalidJson = await invalidJsonWaiter;
    assert.equal(invalidJson.error.code, 'INVALID_REQUEST');
    assert.match(invalidJson.error.message, /Invalid JSON/);
    const missingMethodWaiter = client.waitForResponse((message) => message.id === 'bad-1' && message.ok === false);
    client.sendRaw(JSON.stringify({ id: 'bad-1' }));
    const missingMethod = await missingMethodWaiter;
    assert.equal(missingMethod.error.code, 'INVALID_REQUEST');
    const nonObjectWaiter = client.waitForResponse((message) => message.id === null && message.ok === false);
    client.sendRaw('123');
    const nonObject = await nonObjectWaiter;
    assert.equal(nonObject.error.code, 'INVALID_REQUEST');

    for (const sessionId of ['session-2', 'session-4']) {
      const closed = await client.request('session.close', { sessionId });
      assert.equal(closed.ok, true);
      assert.deepEqual(closed.result, { closed: true });
    }
    const emptyStatus = await client.request('pool.status', {});
    assert.deepEqual(emptyStatus.result, { maxSessions: 2, active: 0, waiting: 0, sessions: [] });

    const dwell = { type: 'uniform', minMs: 5, maxMs: 10 };
    const userA = await client.request('session.open', { userId: 'alice', role: '操作员', dwell, dwellSeed: 42, policy: allowed });
    assert.equal(userA.ok, true, JSON.stringify(userA));
    assert.equal(userA.result.userId, 'alice');
    assert.equal(userA.result.role, '操作员');
    assert.deepEqual(userA.result.dwell, { ...dwell, seed: 42 });
    const duplicateUser = await client.request('session.open', { userId: 'alice', policy: allowed });
    assert.equal(duplicateUser.ok, false);
    assert.equal(duplicateUser.error.code, 'USER_ALREADY_OPEN');
    const openDwell = await client.request('repl.eval', {
      sessionId: userA.result.sessionId,
      code: 'await browser.goto(' + JSON.stringify(origin) + '); const filled = await browser.fill("#name", "very-secret-value"); const clicked = await browser.click("#go"); ({ filled, clicked });',
    });
    assert.equal(openDwell.ok, true, JSON.stringify(openDwell));
    assert.equal(openDwell.result.ok, true, openDwell.result.error);
    assert.deepEqual(openDwell.result.value, { filled: true, clicked: true });
    const actionEvents = client.notifications.filter((item) => item.method === 'browser.action' && item.params.sessionId === userA.result.sessionId).map((item) => item.params);
    assert.deepEqual(actionEvents.map((item) => item.action), ['goto', 'dwell', 'fill', 'dwell', 'click', 'dwell']);
    assert.equal(actionEvents.every((item) => item.userId === 'alice' && item.role === '操作员'), true);
    assert.equal(actionEvents[0].target, origin);
    assert.equal(actionEvents[2].target, '#name');
    assert.deepEqual(actionEvents[2].detail, { valueLength: 17 });
    const dwellSamples = actionEvents.filter((item) => item.action === 'dwell');
    assert.deepEqual(dwellSamples.map((item) => [item.detail.seed, item.detail.sampleIndex, item.detail.distribution]), [[42, 1, 'uniform'], [42, 2, 'uniform'], [42, 3, 'uniform']]);
    assert.equal(dwellSamples.every((item) => item.detail.sampledMs >= 5 && item.detail.sampledMs <= 10 && item.durationMs >= 4), true);
    assert.equal(JSON.stringify(client.notifications).includes('very-secret-value'), false);
    assert.equal(JSON.stringify(client.notifications).includes('Ada Lovelace'), false);
    const statusDwell = await client.request('pool.status', {});
    assert.deepEqual(statusDwell.result.sessions.map((session) => [session.sessionId, session.userId, session.role]), [['session-5', 'alice', '操作员']]);
    const closeDwell = await client.request('session.close', { sessionId: userA.result.sessionId });
    assert.deepEqual(closeDwell.result, { closed: true });

    const shutdown = await client.request('shutdown', {});
    assert.equal(shutdown.ok, true);
    assert.deepEqual(shutdown.result, { stopped: true });
    const exit = await client.waitForExit(10000);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(client.problems(), []);
  } finally {
    await client.close();
    await stopPageServer(server);
    rmSync(artifactBase, { recursive: true, force: true });
  }
});

test('worker process applies TEST_ASSISTANT_MAX_BROWSERS and cleans up sessions when stdin ends', { skip: chromeSkipReason === null ? false : chromeSkipReason, timeout: 120000 }, async () => {
  const artifactBase = mkdtempSync(join(tmpdir(), 'test-assistant-worker-eof-'));
  const client = startWorker({ TEST_ASSISTANT_MAX_BROWSERS: '3', TEST_ASSISTANT_ARTIFACT_DIR: artifactBase });
  try {
    const ping = await client.request('ping', {});
    assert.equal(ping.ok, true, JSON.stringify(ping));
    assert.equal(ping.result.pool.maxSessions, 3);
    const opened = await client.request('session.open', { policy: { allowedDomains: ['http://127.0.0.1:*'] } });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.result.sessionId, 'session-1');

    let slowSettled = false;
    const slowPromise = client.request('repl.eval', {
      sessionId: 'session-1',
      code: 'await new Promise((resolve) => setTimeout(resolve, 15000)); "late"',
    });
    void slowPromise.then(() => { slowSettled = true; }, () => { slowSettled = true; });
    await delay(150);
    const exit = await client.endInputAndWait(12000);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(slowSettled, true);
    const slowResult = await slowPromise;
    assert.equal(slowResult.ok, true);
    assert.equal(slowResult.result.ok, false);
    assert.deepEqual(client.problems(), []);
  } finally {
    await client.close();
    rmSync(artifactBase, { recursive: true, force: true });
  }
});

test('worker shutdown closes sessions and rejects queued opens with POOL_CLOSED', { skip: chromeSkipReason === null ? false : chromeSkipReason, timeout: 120000 }, async () => {
  const artifactBase = mkdtempSync(join(tmpdir(), 'test-assistant-worker-shutdown-'));
  const client = startWorker({ TEST_ASSISTANT_MAX_BROWSERS: '1', TEST_ASSISTANT_ARTIFACT_DIR: artifactBase });
  try {
    const opened = await client.request('session.open', {});
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.result.sessionId, 'session-1');
    let queuedSettled = false;
    const queued = client.request('session.open', {});
    void queued.then(() => { queuedSettled = true; }, () => { queuedSettled = true; });
    await delay(200);
    assert.equal(queuedSettled, false);
    const status = await client.request('pool.status', {});
    assert.equal(status.result.active, 1);
    assert.equal(status.result.waiting, 1);
    const shutdown = await client.request('shutdown', {});
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    assert.deepEqual(shutdown.result, { stopped: true });
    const queuedResponse = await queued;
    assert.equal(queuedResponse.ok, false);
    assert.equal(queuedResponse.error.code, 'POOL_CLOSED');
    assert.match(queuedResponse.error.message, /shut down/i);
    const exit = await client.waitForExit(10000);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(client.problems(), []);
  } finally {
    await client.close();
    rmSync(artifactBase, { recursive: true, force: true });
  }
});

test('shared browser relaunches transparently after the last session closes', { skip: chromeSkipReason === null ? false : chromeSkipReason, timeout: 120000 }, async () => {
  const artifactBase = mkdtempSync(join(tmpdir(), 'test-assistant-worker-relaunch-'));
  const { server, origin } = await startPageServer();
  const client = startWorker({ TEST_ASSISTANT_MAX_BROWSERS: '2', TEST_ASSISTANT_ARTIFACT_DIR: artifactBase });
  try {
    const policy = { allowedDomains: ['http://127.0.0.1:*'] };
    const opened1 = await client.request('session.open', { policy });
    assert.equal(opened1.ok, true, JSON.stringify(opened1));
    const first = await client.request('repl.eval', { sessionId: opened1.result.sessionId, code: 'const firstLoc = await browser.goto(' + JSON.stringify(origin) + ', 15000); ({ title: firstLoc.title, marker: "first" })' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(first.result.value, { title: 'Worker RPC Integration', marker: 'first' });
    const closed1 = await client.request('session.close', { sessionId: opened1.result.sessionId });
    assert.equal(closed1.ok, true, JSON.stringify(closed1));
    const idle = await client.request('pool.status', {});
    assert.deepEqual(idle.result, { maxSessions: 2, active: 0, waiting: 0, sessions: [] });

    const opened2 = await client.request('session.open', { policy });
    assert.equal(opened2.ok, true, JSON.stringify(opened2));
    assert.equal(opened2.result.sessionId, 'session-2');
    const second = await client.request('repl.eval', { sessionId: opened2.result.sessionId, code: 'const secondLoc = await browser.goto(' + JSON.stringify(origin) + ', 15000); ({ title: secondLoc.title, marker: "second" })' });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.deepEqual(second.result.value, { title: 'Worker RPC Integration', marker: 'second' });
    const closed2 = await client.request('session.close', { sessionId: opened2.result.sessionId });
    assert.equal(closed2.ok, true, JSON.stringify(closed2));
    const shutdown = await client.request('shutdown', {});
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    const exit = await client.waitForExit(10000);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(client.problems(), []);
  } finally {
    await client.close();
    await stopPageServer(server);
    rmSync(artifactBase, { recursive: true, force: true });
  }
});
