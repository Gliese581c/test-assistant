import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { TsBrowserSession, findChrome } from '../src/index.ts';
import { isStaleInterceptionError } from '../src/browser/session.ts';

let chromeAvailable = true;
try {
  findChrome();
} catch {
  chromeAvailable = false;
}
const browserSkip = chromeAvailable ? false : 'Chrome/Chromium not installed';

async function startFixture() {
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0];
    if (path === '/slow-resource') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Slow Subresource Ready</title><input placeholder="请输入账号"><img src="/never-finishes">');
      return;
    }
    if (path === '/never-finishes') {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      response.write('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">');
      return; // Deliberately never end this subresource: loadEventFired stays pending.
    }
    if (path === '/stall') {
      return; // Deliberately never send headers: the navigation never commits.
    }
    if (path === '/minimal') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Readiness Minimal</title><h1>ready</h1>');
      return;
    }
    if (path === '/redirect') {
      response.writeHead(302, { location: '/minimal' });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fixture server has no TCP port');
  return {
    origin: 'http://127.0.0.1:' + String(address.port),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('stale interception classification requires both -32602 and Invalid InterceptionId', () => {
  assert.equal(isStaleInterceptionError(new Error('Fetch.continueRequest: {"code":-32602,"message":"Invalid InterceptionId."}')), true);
  assert.equal(isStaleInterceptionError(new Error('Fetch.failRequest: {"code":-32602,"message":"Invalid InterceptionId."}')), true);
  assert.equal(isStaleInterceptionError('Fetch.continueRequest: {"code":-32602,"message":"Invalid InterceptionId."}'), true);
  assert.equal(isStaleInterceptionError(new Error('Fetch.continueRequest: {"code":-32602,"message":"No target with given id found"}')), false);
  assert.equal(isStaleInterceptionError(new Error('Fetch.continueRequest: {"code":-32000,"message":"Invalid InterceptionId."}')), false);
  assert.equal(isStaleInterceptionError(new Error('Fetch.continueRequest: Invalid InterceptionId.')), false);
  assert.equal(isStaleInterceptionError(new Error('Fetch.continueRequest: CDP connection closed')), false);
  assert.equal(isStaleInterceptionError(null), false);
});

test('normal navigation still resolves to the final redirected document', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const location = await session.navigate(fixture.origin + '/redirect', 5000);
    assert.equal(location.url, fixture.origin + '/minimal');
    assert.equal(location.title, 'Readiness Minimal');
  } finally {
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});

test('navigate accepts a committed interactive/complete document when a slow subresource delays loadEventFired', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const started = Date.now();
    const location = await session.navigate(fixture.origin + '/slow-resource', 500);
    const elapsed = Date.now() - started;
    assert.equal(location.url, fixture.origin + '/slow-resource');
    assert.equal(location.title, 'Slow Subresource Ready');
    assert.ok(elapsed >= 450 && elapsed < 8000, 'expected one bounded load timeout + immediate state probe, elapsed=' + String(elapsed));
    assert.equal(await session.evaluate('document.querySelector(\'input[placeholder="请输入账号"]\') !== null'), true);
    assert.ok(['interactive', 'complete'].includes(await session.evaluate('document.readyState')));
  } finally {
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});

test('navigate rejects an uncommitted navigation instead of accepting the initial about:blank document', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const started = Date.now();
    await assert.rejects(session.navigate(fixture.origin + '/stall', 500), (error) => {
      assert.match(error.message, /^Page\.readyState: (?:navigation not ready|snapshot unavailable)/);
      assert.match(error.message, /committed=false|Runtime\.evaluate: CDP call timed out/);
      return true;
    });
    assert.ok(Date.now() - started < 8000);
    // A failed soft-readiness probe must not leak listeners or poison later navigations.
    const location = await session.navigate(fixture.origin + '/minimal', 5000);
    assert.equal(location.title, 'Readiness Minimal');
  } finally {
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});

test('navigate does not mistake a previous ready document for a newly committed stalled navigation', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const first = await session.navigate(fixture.origin + '/minimal', 5000);
    assert.equal(first.title, 'Readiness Minimal');
    await assert.rejects(session.navigate(fixture.origin + '/stall', 500), (error) => {
      assert.match(error.message, /^Page\.readyState: (?:navigation not ready|snapshot unavailable)/);
      assert.match(error.message, /committed=false|Runtime\.evaluate: CDP call timed out/);
      return true;
    });
    // The stalled navigation is abandoned rather than returning the previous document as a success.
    const recovered = await session.navigate(fixture.origin + '/minimal', 5000);
    assert.equal(recovered.title, 'Readiness Minimal');
  } finally {
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});

test('stale Invalid InterceptionId from a cancelled paused request is silenced', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto', policy: { allowedDomains: ['http://127.0.0.1:*'] } });
  const connection = session.connection;
  const originalSend = connection.send.bind(connection);
  const originalWarn = console.warn;
  const warnings = [];
  let injected = false;
  try {
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    connection.send = async (method, params, sessionId, timeoutMs) => {
      if (!injected && method === 'Fetch.continueRequest') {
        injected = true;
        await originalSend(method, params, sessionId, timeoutMs);
        // The browser has already resumed the request; the late caller sees a stale interception id.
        throw new Error('Fetch.continueRequest: {"code":-32602,"message":"Invalid InterceptionId."}');
      }
      return originalSend(method, params, sessionId, timeoutMs);
    };
    const location = await session.navigate(fixture.origin + '/minimal', 10000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(location.title, 'Readiness Minimal');
    assert.equal(injected, true);
    assert.deepEqual(warnings.filter((warning) => warning.includes('Invalid InterceptionId')), []);
  } finally {
    connection.send = originalSend;
    console.warn = originalWarn;
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});

test('non-stale Fetch failure still emits an unblock warning', { skip: browserSkip }, async () => {
  const fixture = await startFixture();
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto', policy: { allowedDomains: ['http://127.0.0.1:*'] } });
  const connection = session.connection;
  const originalSend = connection.send.bind(connection);
  const originalWarn = console.warn;
  const warnings = [];
  let injected = false;
  try {
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    connection.send = async (method, params, sessionId, timeoutMs) => {
      if (!injected && method === 'Fetch.continueRequest') {
        injected = true;
        await originalSend(method, params, sessionId, timeoutMs);
        // Non-stale primary failure: the fallback cannot recover an already resumed request and must stay visible.
        throw new Error('Fetch.continueRequest: {"code":-32000,"message":"Synthetic upstream failure"}');
      }
      return originalSend(method, params, sessionId, timeoutMs);
    };
    await session.navigate(fixture.origin + '/minimal', 10000);
    const deadline = Date.now() + 2000;
    const expectedWarning = (warning) => warning.includes('could not unblock paused request') && warning.includes('Synthetic upstream failure');
    while (!warnings.some(expectedWarning) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(injected, true);
    assert.ok(warnings.some(expectedWarning), warnings.join(' | '));
  } finally {
    connection.send = originalSend;
    console.warn = originalWarn;
    await session.close().catch(() => undefined);
    await fixture.close();
  }
});
