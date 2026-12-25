import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CellRepl, browserBindings, createBrowserHelpers } from '../src/index.ts';

function fakeKernel() {
  const calls = [];
  let polls = 0;
  const axNodes = [
    { nodeId: '1', role: 'RootWebArea', name: 'Demo', ignored: false, properties: {} },
    { nodeId: '2', role: 'button', name: 'Go', ignored: false, properties: {} },
  ];
  const kernel = {
    async navigate(url, timeoutMs) {
      calls.push({ method: 'navigate', url, timeoutMs });
      return { url, title: 'Demo' };
    },
    async evaluate(expression) {
      calls.push({ method: 'evaluate', expression });
      if (expression === 'document.title') return 'Demo Title';
      if (expression === 'location.href') return 'http://127.0.0.1:3000/';
      if (expression === 'Boolean(window.ready)') {
        polls += 1;
        return polls >= 2;
      }
      if (expression.startsWith('Boolean(document.querySelector(')) return true;
      if (expression.includes('location.href, title')) return { url: 'http://127.0.0.1:3000/', title: 'Demo Title', width: 1280, height: 720 };
      if (expression.includes('getBoundingClientRect')) {
        if (expression.includes('"#go"')) return { ok: true, x: 120, y: 240 };
        if (expression.includes('"#save"')) return { ok: true, x: 300, y: 180 };
        if (expression.includes('"#covered"')) return { ok: false, reason: 'occluded' };
        return { ok: false, reason: 'not-found' };
      }
      if (expression.includes('HTMLSelectElement')) {
        const known = expression.includes('"#color"') && (expression.includes('"Green"') || expression.includes('"g"'));
        return known ? { ok: true } : { ok: false, reason: 'not-found' };
      }
      if (expression.includes('el.focus()')) {
        return expression.includes('"#name"') || expression.includes('"#go"') ? { ok: true } : { ok: false, reason: 'not-found' };
      }
      if (expression.includes('dispatchEvent')) return { ok: expression.includes('"#name"') };
      if (expression.includes('el.innerText')) return expression.includes('"#title"') ? 'Hello' : null;
      throw new Error('unexpected expression: ' + expression);
    },
    async command(method, params) {
      calls.push({ method: 'command', commandMethod: method, params });
      return {};
    },
    async screenshot(fullPage) {
      calls.push({ method: 'screenshot', fullPage });
      return new Uint8Array([137, 80, 78, 71]);
    },
    async ax() { return axNodes; },
    async close() {},
  };
  return { kernel, calls };
}

test('browser helpers compose fake kernel for navigation, observation, actions and artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-helpers-'));
  try {
    const { kernel, calls } = fakeKernel();
    const browser = createBrowserHelpers({ kernel, artifactDir: dir });
    assert.deepEqual(await browser.goto('http://127.0.0.1:3000/', 5000), { url: 'http://127.0.0.1:3000/', title: 'Demo' });
    assert.equal(await browser.title(), 'Demo Title');
    assert.equal(await browser.url(), 'http://127.0.0.1:3000/');
    assert.equal(await browser.text('#title'), 'Hello');
    assert.equal(await browser.text('#missing'), null);
    assert.equal(await browser.click('#go'), true);
    assert.equal(await browser.click('#missing'), false);
    const mouseCalls = calls.filter((call) => call.method === 'command').map((call) => call.params);
    assert.deepEqual(mouseCalls.map((call) => call.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.equal(mouseCalls[1].x, 120);
    assert.equal(mouseCalls[1].y, 240);
    assert.equal(mouseCalls[1].button, 'left');
    assert.equal(mouseCalls[1].buttons, 1);
    assert.equal(await browser.fill('#name', 'Ada "Lovelace"'), true);
    assert.equal(await browser.fill('#missing', 'x'), false);
    assert.equal(await browser.waitFor('window.ready', 500, 10), true);
    assert.equal(await browser.waitForSelector('#go', 500, 10), true);

    const ax = await browser.ax();
    assert.deepEqual(ax.nodes.map((node) => node.role + ':' + node.name), ['RootWebArea:Demo', 'button:Go']);
    assert.equal(ax.text, 'RootWebArea "Demo"\nbutton "Go"');

    const shot = await browser.screenshot({ fullPage: true });
    assert.equal(shot.bytes, 4);
    assert.equal(existsSync(shot.path), true);
    assert.equal(shot.path.startsWith(dir), true);
    assert.deepEqual([...readFileSync(shot.path)], [137, 80, 78, 71]);
    assert.equal(calls.some((call) => call.method === 'screenshot' && call.fullPage === true), true);

    const observed = await browser.observe({ includeScreenshot: true });
    assert.equal(observed.url, 'http://127.0.0.1:3000/');
    assert.equal(observed.title, 'Demo Title');
    assert.deepEqual(observed.viewport, { width: 1280, height: 720 });
    assert.equal(observed.ax?.length, 2);
    assert.equal(observed.screenshot?.bytes, 4);
    const withoutAx = await browser.observe({ includeAx: false });
    assert.equal('ax' in withoutAx, false);
    assert.equal('screenshot' in withoutAx, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mouse helpers reject occluded targets and dispatch exact CDP sequences at target coordinates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-mouse-'));
  try {
    const { kernel, calls } = fakeKernel();
    const browser = createBrowserHelpers({ kernel, artifactDir: dir });
    const commandCalls = () => calls.filter((call) => call.method === 'command');
    const lastEvaluate = () => calls.filter((call) => call.method === 'evaluate').at(-1).expression;

    assert.equal(await browser.click('#covered'), false);
    assert.deepEqual(commandCalls(), []);
    const clickExpression = lastEvaluate();
    assert.match(clickExpression, /elementFromPoint/);
    assert.equal(clickExpression.indexOf('scrollIntoView') < clickExpression.indexOf('getBoundingClientRect'), true);
    assert.equal(clickExpression.indexOf('getBoundingClientRect') < clickExpression.indexOf('elementFromPoint'), true);
    assert.match(clickExpression, /behavior: "instant"/);
    assert.match(clickExpression, /el\.disabled === true/);

    calls.length = 0;
    assert.equal(await browser.click('#go'), true);
    let events = commandCalls().map((call) => call.params);
    assert.deepEqual(events.map((event) => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.deepEqual(events[0], { type: 'mouseMoved', x: 120, y: 240, button: 'none', buttons: 0 });
    assert.deepEqual(events[1], { type: 'mousePressed', x: 120, y: 240, button: 'left', buttons: 1, clickCount: 1 });
    assert.deepEqual(events[2], { type: 'mouseReleased', x: 120, y: 240, button: 'left', buttons: 0, clickCount: 1 });
    assert.equal(commandCalls().every((call) => call.commandMethod === 'Input.dispatchMouseEvent'), true);

    calls.length = 0;
    assert.equal(await browser.hover('#covered'), false);
    assert.deepEqual(commandCalls(), []);
    assert.equal(await browser.hover('#save'), true);
    assert.deepEqual(commandCalls().map((call) => call.params), [{ type: 'mouseMoved', x: 300, y: 180, button: 'none', buttons: 0 }]);

    calls.length = 0;
    assert.equal(await browser.dblclick('#covered'), false);
    assert.deepEqual(commandCalls(), []);
    assert.equal(await browser.dblclick('#go'), true);
    events = commandCalls().map((call) => call.params);
    assert.deepEqual(events.map((event) => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased']);
    assert.deepEqual(events.map((event) => event.clickCount ?? null), [null, 1, 1, 2, 2]);
    assert.equal(events.slice(1).every((event) => event.x === 120 && event.y === 240 && event.button === 'left'), true);
    assert.deepEqual(events.slice(1).map((event) => event.buttons), [1, 0, 1, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('press maps named and single-character keys to trusted CDP key events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-keys-'));
  try {
    const { kernel, calls } = fakeKernel();
    const browser = createBrowserHelpers({ kernel, artifactDir: dir });
    const keyEvents = () => calls.filter((call) => call.method === 'command').map((call) => call.params);

    assert.equal(await browser.press('Enter'), true);
    let events = keyEvents();
    assert.deepEqual(events.map((event) => event.type), ['keyDown', 'keyUp']);
    assert.equal(events[0].key, 'Enter');
    assert.equal(events[0].code, 'Enter');
    assert.equal(events[0].windowsVirtualKeyCode, 13);
    assert.equal(events[0].nativeVirtualKeyCode, 13);
    assert.equal(events[0].text, '\r');
    assert.equal(events[0].unmodifiedText, '\r');
    assert.equal('text' in events[1], false);
    assert.equal(calls.every((call) => call.method === 'command' && call.commandMethod === 'Input.dispatchKeyEvent'), true);

    calls.length = 0;
    assert.equal(await browser.press('Tab', '#name'), true);
    const evaluateIndex = calls.findIndex((call) => call.method === 'evaluate');
    const commandIndex = calls.findIndex((call) => call.method === 'command');
    assert.equal(evaluateIndex >= 0 && evaluateIndex < commandIndex, true);
    assert.match(calls[evaluateIndex].expression, /el\.focus\(\)/);
    events = keyEvents();
    assert.equal(events[0].key, 'Tab');
    assert.equal(events[0].code, 'Tab');
    assert.equal(events[0].windowsVirtualKeyCode, 9);
    assert.equal('text' in events[0], false);

    calls.length = 0;
    assert.equal(await browser.press('Enter', '#missing'), false);
    assert.equal(calls.some((call) => call.method === 'command'), false);
    assert.equal(await browser.press('NotAKey'), false);
    assert.equal(calls.some((call) => call.method === 'command'), false);

    const expected = [
      ['Escape', 'Escape', 'Escape', 27, null, 0],
      ['Backspace', 'Backspace', 'Backspace', 8, null, 0],
      ['Delete', 'Delete', 'Delete', 46, null, 0],
      ['Space', ' ', 'Space', 32, ' ', 0],
      [' ', ' ', 'Space', 32, ' ', 0],
      ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', 37, null, 0],
      ['ArrowUp', 'ArrowUp', 'ArrowUp', 38, null, 0],
      ['ArrowRight', 'ArrowRight', 'ArrowRight', 39, null, 0],
      ['ArrowDown', 'ArrowDown', 'ArrowDown', 40, null, 0],
      ['a', 'a', 'KeyA', 65, 'a', 0],
      ['A', 'A', 'KeyA', 65, 'A', 8],
      ['7', '7', 'Digit7', 55, '7', 0],
      ['!', '!', 'Digit1', 49, '!', 8],
    ];
    for (const [key, eventKey, code, keyCode, text, modifiers] of expected) {
      calls.length = 0;
      assert.equal(await browser.press(key), true, key);
      events = keyEvents();
      assert.equal(events.length, 2, key);
      assert.equal(events[0].type, 'keyDown', key);
      assert.equal(events[0].key, eventKey, key);
      assert.equal(events[0].code, code, key);
      assert.equal(events[0].windowsVirtualKeyCode, keyCode, key);
      assert.equal(events[0].nativeVirtualKeyCode, keyCode, key);
      assert.equal(events[0].modifiers, modifiers, key);
      assert.equal(events[1].type, 'keyUp', key);
      assert.equal(events[1].code, code, key);
      if (text === null) {
        assert.equal('text' in events[0], false, key);
      } else {
        assert.equal(events[0].text, text, key);
        assert.equal(events[0].unmodifiedText, text, key);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('select picks an option by value or label and dispatches synthetic input and change events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-select-'));
  try {
    const { kernel, calls } = fakeKernel();
    const browser = createBrowserHelpers({ kernel, artifactDir: dir });
    assert.equal(await browser.select('#color', 'Green'), true);
    const expression = calls.filter((call) => call.method === 'evaluate').at(-1).expression;
    assert.match(expression, /tagName !== "SELECT"/);
    assert.match(expression, /item\.value === wanted/);
    assert.match(expression, /item\.label/);
    assert.match(expression, /new Event\("input", \{ bubbles: true \}\)/);
    assert.match(expression, /new Event\("change", \{ bubbles: true \}\)/);
    assert.match(expression, /HTMLSelectElement\.prototype/);
    assert.equal(expression.includes('"Green"'), true);
    assert.equal(await browser.select('#color', 'Purple'), false);
    assert.equal(await browser.select('#missing', 'Green'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser capability works inside persistent TypeScript cells and is restored on reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-cells-'));
  const repl = new CellRepl({ bindings: browserBindings(createBrowserHelpers({ kernel: fakeKernel().kernel, artifactDir: dir })) });
  try {
    const result = await repl.execute(`
      const location = await browser.goto('http://127.0.0.1:3000/');
      const observation = await browser.observe({ includeScreenshot: false });
      const clicked = await browser.click('#go');
      const filled = await browser.fill('#name', 'Ada');
      ({ location, observation, clicked, filled, heading: await browser.text('#title') });
    `);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.value.location.title, 'Demo');
    assert.equal(result.value.observation.title, 'Demo Title');
    assert.equal(result.value.observation.ax[1].name, 'Go');
    assert.equal(result.value.clicked, true);
    assert.equal(result.value.filled, true);
    assert.equal(result.value.heading, 'Hello');

    const reset = await repl.execute('typeof browser.goto', { reset: true });
    assert.equal(reset.ok, true);
    assert.equal(reset.value, 'function');
  } finally {
    await repl.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser helpers capture replayable atomic payloads only for successful actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-atoms-'));
  try {
    const { kernel, calls } = fakeKernel();
    const records = [];
    const browser = createBrowserHelpers({ kernel, artifactDir: dir, captureAtoms: true, onAction: (record) => records.push(record) });
    await browser.goto('http://127.0.0.1:3000/');
    assert.equal(await browser.title(), 'Demo Title');
    assert.equal(await browser.fill('#name', 'Ada'), true);
    assert.equal(await browser.evaluate('EXPLODE'), null);
    assert.equal(await browser.evaluate('document.title'), 'Demo Title');
    const goto = records.find((record) => record.action === 'goto');
    assert.deepEqual(goto.atom, { type: 'goto', url: 'http://127.0.0.1:3000/' });
    const title = records.find((record) => record.action === 'title');
    assert.deepEqual(title.atom, { type: 'title', pageUrl: 'http://127.0.0.1:3000/' });
    const fill = records.find((record) => record.action === 'fill');
    assert.equal(fill.ok, true);
    assert.deepEqual(fill.detail, { valueLength: 3 });
    assert.equal('atom' in fill, false);
    assert.deepEqual(Object.keys(fill.detail), ['valueLength']);
    assert.equal(JSON.stringify(records).includes('"value":"Ada"'), false);
    const failed = records.find((record) => record.action === 'evaluate' && !record.ok);
    assert.ok(failed && failed.detail.error.includes('unexpected expression'));
    assert.equal('atom' in failed, false);
    const okEvaluate = records.find((record) => record.action === 'evaluate' && record.ok);
    assert.deepEqual(okEvaluate.atom, { type: 'evaluate', expression: 'document.title', awaitPromise: false, pageUrl: 'http://127.0.0.1:3000/' });
    assert.equal(calls.some((call) => call.method === 'evaluate' && call.expression === 'location.href'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
