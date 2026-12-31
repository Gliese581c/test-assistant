import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TsBrowserSession, findChrome } from '../../browser-core/src/index.ts';
import { CellRepl, WorkerService, browserBindings, createBrowserHelpers, createSessionKernel } from '../src/index.ts';

let chromeFound = true;
try {
  findChrome();
} catch {
  chromeFound = false;
}

test('real Chrome: REPL cell drives trimmed kernel through browser helpers', { skip: chromeFound ? false : 'Chrome/Chromium not installed' }, async () => {
  const artifactDir = mkdtempSync(join(tmpdir(), 'test-assistant-browser-'));
  const html = '<!doctype html><title>Kernel Integration</title><h1>Browser kernel</h1><input id="name"><button id="go" onclick="document.getElementById(\'out\').textContent = document.getElementById(\'name\').value || \'clicked\'" onpointerdown="window.__trustedPointerDown = event.isTrusted">Go</button><div id="out">idle</div>';
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const origin = 'http://127.0.0.1:' + String(address.port) + '/';
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto', policy: { allowedDomains: ['http://127.0.0.1:*'] } });
  const repl = new CellRepl({ bindings: browserBindings(createBrowserHelpers({ kernel: createSessionKernel(session), artifactDir })) });
  try {
    const denied = await repl.execute('await browser.goto("http://example.invalid/")');
    assert.equal(denied.ok, false);
    assert.match(denied.error ?? '', /domain not-allowed/);

    const result = await repl.execute(`
      const location = await browser.goto(${JSON.stringify(origin)});
      const title = await browser.title();
      const filled = await browser.fill('#name', 'Ada Lovelace');
      const clicked = await browser.click('#go');
      const observed = await browser.observe({ includeScreenshot: false });
      const tree = await browser.ax();
      const shot = await browser.screenshot();
      const text = await browser.text('#out');
      const value = await browser.evaluate<string>('document.getElementById("name").value');
      const trustedPointerDown = await browser.evaluate<boolean>('window.__trustedPointerDown === true');
      ({ location, title, filled, clicked, observed, tree, shot, text, value, trustedPointerDown });
    `);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.location.title, 'Kernel Integration');
    assert.equal(result.value.title, 'Kernel Integration');
    assert.equal(result.value.filled, true);
    assert.equal(result.value.clicked, true);
    assert.equal(result.value.value, 'Ada Lovelace');
    assert.equal(result.value.text, 'Ada Lovelace');
    assert.equal(result.value.trustedPointerDown, true);
    assert.equal(result.value.observed.url, origin);
    assert.equal(result.value.observed.title, 'Kernel Integration');
    assert.equal(result.value.tree.text.includes('button "Go"'), true);
    assert.equal(result.value.observed.ax.some((node) => node.role === 'heading' && node.name === 'Browser kernel'), true);
    assert.equal(result.value.shot.bytes > 0, true);
    assert.equal(existsSync(result.value.shot.path), true);
    const png = readFileSync(result.value.shot.path);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  } finally {
    await repl.close();
    await session.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('real Chrome: trusted hover, dblclick, keyboard press, select and occlusion rejection', { skip: chromeFound ? false : 'Chrome/Chromium not installed' }, async () => {
  const artifactDir = mkdtempSync(join(tmpdir(), 'test-assistant-actions-'));
  const html = [
    '<!doctype html><html><head><meta charset="utf-8"><title>Trusted Actions</title>',
    '<style>body { margin: 16px; font-family: sans-serif; } .stack { position: relative; display: inline-block; width: 140px; height: 36px; } .stack button { width: 140px; height: 36px; } #overlay { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.2); } #pass { position: absolute; inset: 0; pointer-events: none; } #status { margin-top: 10px; }</style></head><body>',
    '<form id="form" onsubmit="event.preventDefault(); window.__submits = (window.__submits || 0) + 1; document.getElementById(\'status\').textContent = \'submitted\';">',
    '<input id="query" name="query"><button id="submit-btn" type="submit">Submit</button></form>',
    '<div id="hover-box" style="width:120px;height:32px;background:#ddd" onmouseenter="window.__hovered = true">Hover</div>',
    '<button id="dbl" ondblclick="window.__dbl = (window.__dbl || 0) + 1">Double</button>',
    '<div class="stack"><button id="covered" onclick="window.__coveredClicked = true">Covered</button><div id="overlay"></div></div>',
    '<div class="stack"><button id="pass-through" onclick="window.__passClicked = true">Pass</button><div id="pass"></div></div>',
    '<button id="disabled" disabled onclick="window.__disabledClicked = true">Disabled</button>',
    '<select id="color" oninput="window.__inputs = (window.__inputs || 0) + 1" onchange="window.__changes = (window.__changes || 0) + 1"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>',
    '<div id="status">idle</div>',
    '</body></html>',
  ].join('');
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const origin = 'http://127.0.0.1:' + String(address.port) + '/';
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto', policy: { allowedDomains: ['http://127.0.0.1:*'] } });
  const repl = new CellRepl({ bindings: browserBindings(createBrowserHelpers({ kernel: createSessionKernel(session), artifactDir })) });
  try {
    const result = await repl.execute(`
      const location = await browser.goto(${JSON.stringify(origin)});
      const hovered = await browser.hover('#hover-box');
      const hoverSeen = await browser.evaluate('window.__hovered === true');
      const coveredHover = await browser.hover('#covered');
      const coveredClick = await browser.click('#covered');
      const passClick = await browser.click('#pass-through');
      const disabledClick = await browser.click('#disabled');
      const doubled = await browser.dblclick('#dbl');
      const dblCount = await browser.evaluate('window.__dbl || 0');
      const typed = await browser.press('a', '#query');
      const pressed = await browser.press('Enter', '#query');
      const status = await browser.text('#status');
      const queryValue = await browser.evaluate('document.getElementById("query").value');
      const selectedByLabel = await browser.select('#color', 'Green');
      const valueByLabel = await browser.evaluate('document.getElementById("color").value');
      const selectedByValue = await browser.select('#color', 'b');
      const valueByValue = await browser.evaluate('document.getElementById("color").value');
      const missingOption = await browser.select('#color', 'Purple');
      const notSelect = await browser.select('#query', 'a');
      const state = await browser.evaluate('({ submits: window.__submits || 0, coveredClicked: window.__coveredClicked === true, passClicked: window.__passClicked === true, dbl: window.__dbl || 0, inputs: window.__inputs || 0, changes: window.__changes || 0 })');
      ({ location, hovered, hoverSeen, coveredHover, coveredClick, passClick, disabledClick, doubled, dblCount, typed, pressed, status, queryValue, selectedByLabel, valueByLabel, selectedByValue, valueByValue, missingOption, notSelect, state });
    `);
    assert.equal(result.ok, true, result.error);
    const value = result.value;
    assert.equal(value.location.title, 'Trusted Actions');
    assert.equal(value.hovered, true);
    assert.equal(value.hoverSeen, true);
    assert.equal(value.coveredHover, false);
    assert.equal(value.coveredClick, false);
    assert.equal(value.passClick, true);
    assert.equal(value.disabledClick, false);
    assert.equal(value.doubled, true);
    assert.equal(value.dblCount, 1);
    assert.equal(value.typed, true);
    assert.equal(value.pressed, true);
    assert.equal(value.status, 'submitted');
    assert.equal(value.queryValue, 'a');
    assert.equal(value.selectedByLabel, true);
    assert.equal(value.valueByLabel, 'g');
    assert.equal(value.selectedByValue, true);
    assert.equal(value.valueByValue, 'b');
    assert.equal(value.missingOption, false);
    assert.equal(value.notSelect, false);
    assert.equal(value.state.submits, 1);
    assert.equal(value.state.coveredClicked, false);
    assert.equal(value.state.passClicked, true);
    assert.equal(value.state.dbl, 1);
    assert.equal(value.state.inputs, 2);
    assert.equal(value.state.changes, 2);
  } finally {
    await repl.close();
    await session.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('real Chrome: action.run replays one atomic action, restores its page and reports failures without throwing', { skip: chromeFound ? false : 'Chrome/Chromium not installed' }, async () => {
  const artifactDir = mkdtempSync(join(tmpdir(), 'test-assistant-atomic-replay-'));
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(request.url === '/other' ? '<!doctype html><title>Other Page</title><h1>Other</h1>' : '<!doctype html><title>Home Page</title><h1>Home</h1><button id="go">Go</button><div id="list"><span>one</span></div>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const origin = 'http://127.0.0.1:' + String(address.port);
  const events = [];
  const service = new WorkerService({ baseArtifactDir: artifactDir, headless: true, onAction: (event) => events.push(event) });
  try {
    const opened = await service.openSession({ policy: { allowedDomains: [origin + '/*'] } });
    const sessionId = opened.sessionId;
    const first = await service.evalInSession({ sessionId, code: `await browser.goto(${JSON.stringify(origin + '/')}); await browser.title();` });
    assert.equal(first.ok, true, first.error);
    const titleAtom = events.find((event) => event.action === 'title' && event.ok && event.atom)?.atom;
    assert.deepEqual(titleAtom, { type: 'title', pageUrl: origin + '/' });
    const gotoOther = await service.evalInSession({ sessionId, code: `await browser.goto(${JSON.stringify(origin + '/other')});` });
    assert.equal(gotoOther.ok, true, gotoOther.error);
    events.length = 0;
    const replayed = await service.runAtomicAction({ sessionId, action: titleAtom });
    assert.deepEqual(replayed, { ok: true });
    const titleEvent = events.find((event) => event.action === 'title');
    assert.equal(titleEvent?.ok, true);
    const backHome = await service.evalInSession({ sessionId, code: 'await browser.title()' });
    assert.equal(backHome.ok, true, backHome.error);
    assert.equal(backHome.value, 'Home Page');
    events.length = 0;
    const failed = await service.runAtomicAction({ sessionId, action: { type: 'evaluate', expression: 'document.querySelector("#missing").querySelectorAll("li")', awaitPromise: false, pageUrl: origin + '/' } });
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? '', /Cannot read|evaluate failed|null/);
    assert.equal(events.find((event) => event.action === 'evaluate')?.ok, false);
    events.length = 0;
    const recovered = await service.runAtomicAction({ sessionId, action: { type: 'goto', url: origin + '/other' } });
    assert.deepEqual(recovered, { ok: true });
    assert.equal(events.find((event) => event.action === 'goto')?.target, origin + '/other');
    const unsupported = await service.runAtomicAction({ sessionId, action: { type: 'not-a-real-action' } });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.error ?? '', /unsupported atomic action/);
  } finally {
    await service.shutdown();
    server.closeAllConnections?.();
    server.close();
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('real Chrome: session.park releases page and REPL runtime, then eval and action.run auto-resume in the same context', { skip: chromeFound ? false : 'Chrome/Chromium not installed' }, async () => {
  const artifactDir = mkdtempSync(join(tmpdir(), 'test-assistant-park-'));
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (request.url === '/set') {
      response.end('<!doctype html><title>Park Set</title><script>document.cookie="ta=1; path=/"; localStorage.setItem("ta","saved");</script>');
    } else {
      response.end('<!doctype html><title>Park Read</title><span>kept</span>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const origin = 'http://127.0.0.1:' + String(address.port);
  const service = new WorkerService({ baseArtifactDir: artifactDir, headless: true });
  try {
    const opened = await service.openSession({ policy: { allowedDomains: [origin + '/*'] } });
    const sessionId = opened.sessionId;
    const set = await service.evalInSession({ sessionId, code: 'await browser.goto(' + JSON.stringify(origin + '/set') + '); globalThis.__replMarker = 1; await browser.title();' });
    assert.equal(set.ok, true, set.error);
    assert.equal(set.value, 'Park Set');
    assert.deepEqual(await service.handle('session.park', { sessionId }), { parked: true });
    const parkedStatus = service.poolStatus();
    assert.equal(parkedStatus.sessions.find((session) => session.sessionId === sessionId)?.parked, true);
    const resumed = await service.evalInSession({
      sessionId,
      code: '({ title: await browser.title(), cookie: await browser.evaluate(\'document.cookie\'), local: await browser.evaluate(\'localStorage.getItem("ta")\'), marker: typeof globalThis.__replMarker })',
    });
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.value.title, 'Park Set');
    assert.equal(resumed.value.cookie, 'ta=1');
    assert.equal(resumed.value.local, 'saved');
    assert.equal(resumed.value.marker, 'undefined');
    assert.equal(service.poolStatus().sessions.find((session) => session.sessionId === sessionId)?.parked, undefined);
    await service.handle('session.park', { sessionId });
    assert.deepEqual(await service.runAtomicAction({ sessionId, action: { type: 'title' } }), { ok: true });
    await service.handle('session.park', { sessionId });
    assert.deepEqual(await service.handle('session.close', { sessionId }), { closed: true });
    assert.equal(service.poolStatus().active, 0);
  } finally {
    await service.shutdown();
    server.closeAllConnections?.();
    server.close();
    rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('real Chrome: clickText finds dropdown-style triggers by visible text', { skip: chromeFound ? false : 'Chrome/Chromium not installed' }, async () => {
  const artifactDir = mkdtempSync(join(tmpdir(), 'test-assistant-clicktext-'));
  const html = '<!doctype html><title>Dropdown</title><div style="position:relative;display:inline-block"><a class="ant-dropdown-link ant-dropdown-trigger" href="#" style="display:inline-block;width:100px;height:36px;line-height:36px;text-align:center" onclick="event.preventDefault();document.getElementById(\'out\').textContent=\'opened\'">所有</a><span style="position:absolute;left:40px;top:0;width:30px;height:36px">···</span></div><div id="out">closed</div>';
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP port');
  const origin = 'http://127.0.0.1:' + String(address.port) + '/';
  const session = await TsBrowserSession.open({ headless: true, chromiumSandbox: 'auto', policy: { allowedDomains: ['http://127.0.0.1:*'] } });
  const browser = createBrowserHelpers({ kernel: createSessionKernel(session), artifactDir });
  try {
    await browser.goto(origin);
    assert.equal(await browser.clickText('所有'), true);
    assert.equal(await browser.text('#out'), 'opened');
  } finally {
    await session.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(artifactDir, { recursive: true, force: true });
  }
});
