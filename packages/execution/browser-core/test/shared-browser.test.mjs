import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { SharedBrowser, TsBrowserSession, findChrome, findHeadlessShell } from '../src/index.ts';

let chromeAvailable = true;
try {
  findChrome();
} catch {
  chromeAvailable = false;
}

function originPattern(origin) {
  return origin.replace(/:\d+$/, ':*');
}

async function listen(host, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  return {
    origin: 'http://' + host + ':' + String(address.port),
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(response, body) {
  response.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  response.end(JSON.stringify(body));
}

async function startPolicyFixture() {
  const hits = { allowed: [], cross: [], blocked: [] };
  const cross = await listen('127.0.0.2', (request, response) => {
    const path = request.url ?? '/';
    hits.cross.push(path);
    if (path === '/shared.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      response.end('window.allowedCrossScript = true;');
    } else if (path === '/api/cross') {
      sendJson(response, { ok: true, source: 'cross' });
    } else if (path === '/landing') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Cross Landing</title>');
    } else {
      response.writeHead(404);
      response.end('not found');
    }
  });
  const blocked = await listen('127.0.0.3', (request, response) => {
    const path = request.url ?? '/';
    hits.blocked.push(path);
    if (path === '/blocked.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      response.end('window.blockedScriptLoaded = true;');
    } else if (path === '/api/blocked') {
      sendJson(response, { ok: true, source: 'blocked' });
    } else if (path === '/landing') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Blocked Landing</title>');
    } else {
      response.writeHead(404);
      response.end('not found');
    }
  });
  let allowed;
  try {
    allowed = await listen('127.0.0.1', (request, response) => {
      const path = request.url ?? '/';
      hits.allowed.push(path);
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end([
          '<!doctype html><title>Policy Page</title>',
          '<script src="/same-origin.js"></script>',
          '<script src="' + cross.origin + '/shared.js"></script>',
          '<script src="' + blocked.origin + '/blocked.js"></script>',
          '<img src="/pixel.svg" onload="window.sameImgLoaded = true" onerror="window.sameImgError = true">',
          '<h1>Policy</h1>',
        ].join(''));
      } else if (path === '/minimal') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><title>Policy Minimal</title><h1>minimal</h1>');
      } else if (path === '/same-origin.js') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        response.end('window.sameOriginScript = true;');
      } else if (path === '/pixel.svg') {
        response.writeHead(200, { 'content-type': 'image/svg+xml' });
        response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
      } else if (path === '/api/same') {
        sendJson(response, { ok: true, source: 'same' });
      } else if (path === '/redirect-to-cross') {
        response.writeHead(302, { location: cross.origin + '/landing' });
        response.end();
      } else if (path === '/redirect-to-blocked') {
        response.writeHead(302, { location: blocked.origin + '/landing' });
        response.end();
      } else if (path === '/redirect-api-to-cross') {
        response.writeHead(302, { location: cross.origin + '/api/cross' });
        response.end();
      } else if (path === '/redirect-api-to-blocked') {
        response.writeHead(302, { location: blocked.origin + '/api/blocked' });
        response.end();
      } else {
        response.writeHead(404);
        response.end('not found');
      }
    });
  } catch (error) {
    await Promise.all([cross.close(), blocked.close()]);
    throw error;
  }
  return {
    hits,
    allowedOrigin: allowed.origin,
    crossOrigin: cross.origin,
    blockedOrigin: blocked.origin,
    async close() {
      await Promise.all([allowed.close(), cross.close(), blocked.close()]);
    },
  };
}

test('headless selection prefers installed lightweight chrome-headless-shell', () => {
  const shell = findHeadlessShell();
  if (shell === null) return;
  const saved = process.env.TEST_ASSISTANT_CHROME_PATH;
  delete process.env.TEST_ASSISTANT_CHROME_PATH;
  try {
    assert.equal(findChrome(undefined, { headless: true }), shell);
    let full = null;
    try {
      full = findChrome(undefined, { headless: false });
    } catch {
      full = null;
    }
    if (full !== null) assert.notEqual(full, shell);
  } finally {
    if (saved !== undefined) process.env.TEST_ASSISTANT_CHROME_PATH = saved;
  }
});

test('SharedBrowser isolates BrowserContexts and closes the browser after the last session', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>Shared Context</title><h1>Shared</h1>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const url = 'http://127.0.0.1:' + String(address.port) + '/';
  const policy = { allowedDomains: ['http://127.0.0.1:*'] };
  const host = await SharedBrowser.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    assert.ok(host.executable.length > 0 && existsSync(host.executable));
    const first = await host.newSession(policy);
    const second = await host.newSession(policy);
    assert.equal(host.contextCount, 2);
    assert.equal(first.debugWsUrl, second.debugWsUrl);
    assert.equal(first.ownsBrowser, false);
    assert.equal(second.ownsBrowser, false);
    await first.navigate(url);
    await second.navigate(url);
    assert.equal(await first.evaluate('document.title'), 'Shared Context');
    assert.equal(await second.evaluate('document.title'), 'Shared Context');

    await first.evaluate('localStorage.setItem("session-key", "first"); document.cookie = "sid=first; path=/"');
    await second.evaluate('localStorage.setItem("session-key", "second"); document.cookie = "sid=second; path=/"');
    assert.equal(await first.evaluate('localStorage.getItem("session-key")'), 'first');
    assert.equal(await second.evaluate('localStorage.getItem("session-key")'), 'second');
    assert.equal(await first.evaluate('document.cookie'), 'sid=first');
    assert.equal(await second.evaluate('document.cookie'), 'sid=second');

    await first.close();
    await first.close();
    assert.equal(host.contextCount, 1);
    assert.equal(host.closed, false);
    assert.equal(await second.evaluate('document.title'), 'Shared Context');
    assert.equal(await second.evaluate('localStorage.getItem("session-key")'), 'second');
    const png = await second.screenshot();
    assert.deepEqual([...png.subarray(0, 4)], [137, 80, 78, 71]);

    await second.close();
    assert.equal(host.contextCount, 0);
    assert.equal(host.closed, true);
    await second.close();
  } finally {
    await host.close().catch(() => {});
    server.close();
  }
});

test('SharedBrowser park closes the page target, keeps BrowserContext cookies/localStorage and resumes in the same context', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (request.url === '/set') {
      response.end('<!doctype html><title>Park Set</title><script>document.cookie="ta=1; path=/"; localStorage.setItem("ta","saved"); sessionStorage.setItem("ta","tab");</script>');
    } else {
      response.end('<!doctype html><title>Park Read</title><h1>read</h1>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const base = 'http://127.0.0.1:' + String(address.port);
  const host = await SharedBrowser.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const session = await host.newSession({ allowedDomains: ['http://127.0.0.1:*'] });
    await session.navigate(base + '/set');
    assert.equal(await session.evaluate('document.cookie'), 'ta=1');
    assert.equal(await session.evaluate('localStorage.getItem("ta")'), 'saved');
    assert.equal(session.parked, false);
    await session.park();
    await session.park();
    assert.equal(session.parked, true);
    assert.equal(host.contextCount, 1);
    const targetsAfterPark = await session.connection.send('Target.getTargets');
    assert.equal(targetsAfterPark.targetInfos.some((info) => info.type === 'page' && info.url === base + '/set'), false);
    await session.resume(base + '/read');
    assert.equal(session.parked, false);
    assert.equal(await session.evaluate('document.title'), 'Park Read');
    assert.equal(await session.evaluate('document.cookie'), 'ta=1');
    assert.equal(await session.evaluate('localStorage.getItem("ta")'), 'saved');
    assert.equal(await session.evaluate('sessionStorage.getItem("ta")'), null);
    await assert.rejects(() => session.navigate('http://example.invalid/'), /domain not-allowed/);
    await session.park();
    await session.close();
    assert.equal(host.contextCount, 0);
    assert.equal(host.closed, true);
  } finally {
    await host.close().catch(() => {});
    server.close();
  }
});

test('policy session loads allowed resources and blocks unauthorized subresources, fetch and XHR', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const fixture = await startPolicyFixture();
  let session = null;
  try {
    session = await TsBrowserSession.open({
      headless: true,
      chromiumSandbox: 'auto',
      policy: { allowedDomains: [originPattern(fixture.allowedOrigin), originPattern(fixture.crossOrigin)] },
    });
    await session.navigate(fixture.allowedOrigin + '/');
    assert.equal(await session.evaluate('document.title'), 'Policy Page');
    assert.equal(await session.evaluate('window.sameOriginScript === true'), true);
    assert.equal(await session.evaluate('window.allowedCrossScript === true'), true);
    assert.equal(await session.evaluate('window.blockedScriptLoaded === undefined'), true);
    assert.equal(await session.evaluate('window.sameImgLoaded === true'), true);
    assert.equal(await session.evaluate('window.sameImgError === undefined'), true);
    const result = await session.evaluate(`(async () => {
      const read = (url) => fetch(url).then(async (response) => ({ ok: response.ok, body: await response.json() }), (error) => ({ ok: false, error: error.name }));
      const xhr = (url) => new Promise((resolve) => {
        const request = new XMLHttpRequest();
        request.open('GET', url);
        request.onload = () => resolve({ ok: request.status === 200, body: JSON.parse(request.responseText) });
        request.onerror = () => resolve({ ok: false, error: 'xhr-error' });
        request.send();
      });
      const same = await read('/api/same');
      const cross = await read(${JSON.stringify(fixture.crossOrigin + '/api/cross')});
      const blocked = await read(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')});
      const sameXhr = await xhr('/api/same');
      const blockedXhr = await xhr(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')});
      const dataImg = await new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve('loaded');
        image.onerror = () => resolve('error');
        image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
      });
      const blobUrl = URL.createObjectURL(new Blob(['blob-ok'], { type: 'text/plain' }));
      const blobText = await (await fetch(blobUrl)).text();
      URL.revokeObjectURL(blobUrl);
      const aboutFrame = await new Promise((resolve) => {
        const frame = document.createElement('iframe');
        frame.onload = () => resolve(frame.contentDocument === null ? 'missing' : 'loaded');
        frame.onerror = () => resolve('error');
        frame.src = 'about:blank';
        document.body.appendChild(frame);
      });
      return { same, cross, blocked, sameXhr, blockedXhr, local: { dataImg, blobText, aboutFrame } };
    })()`, true);
    assert.deepEqual(result.same, { ok: true, body: { ok: true, source: 'same' } });
    assert.deepEqual(result.sameXhr, { ok: true, body: { ok: true, source: 'same' } });
    assert.deepEqual(result.cross, { ok: true, body: { ok: true, source: 'cross' } });
    assert.equal(result.blocked.ok, false);
    assert.equal(result.blocked.error, 'TypeError');
    assert.deepEqual(result.blockedXhr, { ok: false, error: 'xhr-error' });
    assert.deepEqual(result.local, { dataImg: 'loaded', blobText: 'blob-ok', aboutFrame: 'loaded' });
    assert.deepEqual(fixture.hits.blocked, []);
    assert.equal(fixture.hits.cross.includes('/api/cross'), true);
  } finally {
    await session?.close().catch(() => {});
    await fixture.close();
  }
});

test('policy session blocks redirects to unauthorized origins and allows authorized redirects', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const fixture = await startPolicyFixture();
  let session = null;
  try {
    session = await TsBrowserSession.open({
      headless: true,
      chromiumSandbox: 'auto',
      policy: { allowedDomains: [originPattern(fixture.allowedOrigin), originPattern(fixture.crossOrigin)] },
    });
    const landing = await session.navigate(fixture.allowedOrigin + '/redirect-to-cross', 10000);
    assert.equal(landing.url, fixture.crossOrigin + '/landing');
    assert.equal(landing.title, 'Cross Landing');

    await assert.rejects(
      session.navigate(fixture.allowedOrigin + '/redirect-to-blocked', 10000),
      /navigation failed: net::ERR_BLOCKED_BY_CLIENT/,
    );
    assert.deepEqual(fixture.hits.blocked, []);

    await session.navigate(fixture.allowedOrigin + '/minimal');
    const redirected = await session.evaluate(`fetch(${JSON.stringify(fixture.allowedOrigin + '/redirect-api-to-cross')}).then((response) => response.json(), (error) => ({ failed: error.name }))`, true);
    assert.deepEqual(redirected, { ok: true, source: 'cross' });
    const blockedRedirect = await session.evaluate(`fetch(${JSON.stringify(fixture.allowedOrigin + '/redirect-api-to-blocked')}).then(() => 'resolved', (error) => 'rejected:' + error.name)`, true);
    assert.equal(blockedRedirect, 'rejected:TypeError');
    assert.deepEqual(fixture.hits.blocked, []);
  } finally {
    await session?.close().catch(() => {});
    await fixture.close();
  }
});

test('prohibitedDomains blocks matching requests while an empty policy leaves cross-origin traffic untouched', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const fixture = await startPolicyFixture();
  let prohibitedSession = null;
  let openSession = null;
  try {
    prohibitedSession = await TsBrowserSession.open({
      headless: true,
      chromiumSandbox: 'auto',
      policy: { prohibitedDomains: [originPattern(fixture.crossOrigin)] },
    });
    await prohibitedSession.navigate(fixture.allowedOrigin + '/');
    assert.equal(await prohibitedSession.evaluate('window.sameOriginScript === true'), true);
    assert.equal(await prohibitedSession.evaluate('window.allowedCrossScript === undefined'), true);
    assert.equal(await prohibitedSession.evaluate('window.blockedScriptLoaded === true'), true);
    const denied = await prohibitedSession.evaluate(`fetch(${JSON.stringify(fixture.crossOrigin + '/api/cross')}).then(() => 'resolved', (error) => 'rejected:' + error.name)`, true);
    assert.equal(denied, 'rejected:TypeError');
    assert.deepEqual(fixture.hits.cross, []);
    await prohibitedSession.close();
    prohibitedSession = null;

    const crossHits = fixture.hits.cross.length;
    const blockedHits = fixture.hits.blocked.length;
    openSession = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto' });
    await openSession.navigate(fixture.allowedOrigin + '/');
    assert.equal(await openSession.evaluate('window.allowedCrossScript === true'), true);
    assert.equal(await openSession.evaluate('window.blockedScriptLoaded === true'), true);
    const probe = await openSession.evaluate(`(async () => {
      const cross = await fetch(${JSON.stringify(fixture.crossOrigin + '/api/cross')}).then((response) => response.json());
      const blocked = await fetch(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')}).then((response) => response.json());
      return { cross, blocked };
    })()`, true);
    assert.deepEqual(probe, { cross: { ok: true, source: 'cross' }, blocked: { ok: true, source: 'blocked' } });
    assert.equal(fixture.hits.cross.length > crossHits, true);
    assert.equal(fixture.hits.blocked.length > blockedHits, true);
  } finally {
    await prohibitedSession?.close().catch(() => {});
    await openSession?.close().catch(() => {});
    await fixture.close();
  }
});

test('SharedBrowser enforces each session policy independently for concurrent paused requests', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const fixture = await startPolicyFixture();
  const host = await SharedBrowser.open({ headless: true, chromiumSandbox: 'auto' });
  try {
    const strict = await host.newSession({ allowedDomains: [originPattern(fixture.allowedOrigin)] });
    const open = await host.newSession({});
    const mixed = await host.newSession({ allowedDomains: [originPattern(fixture.allowedOrigin), originPattern(fixture.crossOrigin)] });
    try {
      await Promise.all([
        strict.navigate(fixture.allowedOrigin + '/minimal'),
        open.navigate(fixture.allowedOrigin + '/minimal'),
        mixed.navigate(fixture.allowedOrigin + '/minimal'),
      ]);
      const probe = `(async () => {
        const attempt = (url) => fetch(url).then(async (response) => ({ ok: response.ok, body: await response.json() }), (error) => ({ ok: false, error: error.name }));
        const results = await Promise.all([
          attempt(${JSON.stringify(fixture.crossOrigin + '/api/cross')}),
          attempt(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')}),
          attempt(${JSON.stringify(fixture.crossOrigin + '/api/cross')}),
        ]);
        return { cross: results[0], blocked: results[1], crossAgain: results[2] };
      })()`;
      const [strictResult, openResult, mixedResult] = await Promise.all([
        strict.evaluate(probe, true),
        open.evaluate(probe, true),
        mixed.evaluate(probe, true),
      ]);
      assert.deepEqual(strictResult, {
        cross: { ok: false, error: 'TypeError' },
        blocked: { ok: false, error: 'TypeError' },
        crossAgain: { ok: false, error: 'TypeError' },
      });
      assert.deepEqual(openResult, {
        cross: { ok: true, body: { ok: true, source: 'cross' } },
        blocked: { ok: true, body: { ok: true, source: 'blocked' } },
        crossAgain: { ok: true, body: { ok: true, source: 'cross' } },
      });
      assert.deepEqual(mixedResult, {
        cross: { ok: true, body: { ok: true, source: 'cross' } },
        blocked: { ok: false, error: 'TypeError' },
        crossAgain: { ok: true, body: { ok: true, source: 'cross' } },
      });
      assert.equal(fixture.hits.cross.filter((path) => path === '/api/cross').length, 4);
      assert.equal(fixture.hits.blocked.filter((path) => path === '/api/blocked').length, 1);

      await strict.close();
      const stillOpen = await open.evaluate(`fetch(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')}).then((response) => response.json())`, true);
      assert.deepEqual(stillOpen, { ok: true, source: 'blocked' });
    } finally {
      await Promise.all([strict.close().catch(() => {}), open.close().catch(() => {}), mixed.close().catch(() => {})]);
    }
  } finally {
    await host.close().catch(() => {});
    await fixture.close();
  }
});

test('attachTarget applies the policy to the new target and stops intercepting the old one', { skip: chromeAvailable ? false : 'Chrome/Chromium not installed' }, async () => {
  const fixture = await startPolicyFixture();
  let session = null;
  try {
    session = await TsBrowserSession.open({
      headless: true,
      chromiumSandbox: 'auto',
      policy: { allowedDomains: [originPattern(fixture.allowedOrigin)] },
    });
    await session.navigate(fixture.allowedOrigin + '/minimal');
    const oldSessionId = session.pageSessionId;
    const created = await session.connection.send('Target.createTarget', { url: 'about:blank' });
    assert.equal(typeof created.targetId, 'string');
    await session.attachTarget(created.targetId);
    assert.notEqual(session.pageSessionId, oldSessionId);
    await session.navigate(fixture.allowedOrigin + '/minimal');
    const blocked = await session.evaluate(`fetch(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')}).then(() => 'resolved', (error) => 'rejected:' + error.name)`, true);
    assert.equal(blocked, 'rejected:TypeError');
    assert.deepEqual(fixture.hits.blocked, []);
    const oldResult = await session.connection.send('Runtime.evaluate', {
      expression: `fetch(${JSON.stringify(fixture.blockedOrigin + '/api/blocked')}).then((response) => response.json())`,
      awaitPromise: true,
      returnByValue: true,
    }, oldSessionId);
    assert.deepEqual(oldResult.result.value, { ok: true, source: 'blocked' });
    assert.deepEqual(fixture.hits.blocked, ['/api/blocked']);
  } finally {
    await session?.close().catch(() => {});
    await fixture.close();
  }
});
