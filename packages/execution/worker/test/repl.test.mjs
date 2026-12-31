import test from 'node:test';
import assert from 'node:assert/strict';
import { CellRepl } from '../src/index.ts';

test('CellRepl keeps typed variables, top-level await, console output and lossless JSON values', async () => {
  const repl = new CellRepl();
  try {
    const first = await repl.execute('const answer: number = 40; answer + 2');
    assert.equal(first.ok, true);
    assert.equal(first.value, 42);

    const second = await repl.execute('const later = await Promise.resolve(answer + 1); console.log("logged", later); ({ later, list: [undefined, 1n] })');
    assert.equal(second.ok, true);
    assert.match(second.output, /logged 41/);
    assert.deepEqual(second.value, { later: 41, list: [null, '1'] });

    const globals = await repl.execute('typeof process + "," + typeof require + "," + typeof fetch + "," + typeof Buffer');
    assert.equal(globals.ok, true);
    assert.equal(globals.value, 'undefined,undefined,undefined,undefined');
  } finally {
    await repl.close();
  }
});

test('CellRepl survives a throwing cell, resets bindings and reports state after reset', async () => {
  const repl = new CellRepl({ bindings: { helperValue: 7 } });
  try {
    const failed = await repl.execute('throw new Error("cell boom")');
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? '', /cell boom/);
    const recovered = await repl.execute('helperValue + 1');
    assert.equal(recovered.ok, true);
    assert.equal(recovered.value, 8);
    const reset = await repl.execute('typeof helperValue', { reset: true });
    assert.equal(reset.ok, true);
    assert.equal(reset.value, 'number');
    const oldVariable = await repl.execute('typeof answer');
    assert.equal(oldVariable.value, 'undefined');
  } finally {
    await repl.close();
  }
});

test('CellRepl park releases the runtime but keeps the REPL reusable with a fresh context', async () => {
  const repl = new CellRepl({ bindings: { helperValue: 7 } });
  try {
    const first = await repl.execute('globalThis.marker = 41; helperValue + marker');
    assert.equal(first.ok, true);
    assert.equal(first.value, 48);
    repl.park();
    const after = await repl.execute('({ marker: typeof globalThis.marker, helper: helperValue })');
    assert.equal(after.ok, true, after.error);
    assert.deepEqual(after.value, { marker: 'undefined', helper: 7 });
  } finally {
    await repl.close();
  }
});

test('CellRepl captures async rejections printed on a separate Uncaught line', async () => {
  const repl = new CellRepl({ bindings: { failAsync: async () => { throw new Error('async capability boom'); } } });
  try {
    const result = await repl.execute('await failAsync()');
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Uncaught/);
    assert.match(result.error ?? '', /async capability boom/);
  } finally {
    await repl.close();
  }
});

test('CellRepl reports TypeScript strip errors without killing the context', async () => {
  const repl = new CellRepl();
  try {
    const invalid = await repl.execute('const broken: = 1');
    assert.equal(invalid.ok, false);
    assert.match(invalid.error ?? '', /TypeScript strip failed/);
    const ok = await repl.execute('1 + 1');
    assert.equal(ok.value, 2);
  } finally {
    await repl.close();
  }
});

test('CellRepl cancel and timeout return control without preempting JavaScript', async () => {
  const repl = new CellRepl({ timeoutMs: 150 });
  try {
    const slow = await repl.execute('await new Promise((resolve) => setTimeout(resolve, 400)); 1');
    assert.equal(slow.ok, false);
    assert.match(slow.error ?? '', /timed out after 150ms/);

    const waiting = repl.execute('await new Promise((resolve) => setTimeout(resolve, 400)); 2');
    setTimeout(() => repl.cancel('test cancel'), 20);
    const cancelled = await waiting;
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.error ?? '', /test cancel/);

    const afterCancel = await repl.execute('3');
    assert.equal(afterCancel.ok, false);
    const afterReset = await repl.execute('3', { reset: true });
    assert.equal(afterReset.ok, true);
    assert.equal(afterReset.value, 3);
  } finally {
    await repl.close();
  }
});

test('CellRepl terminates synchronous infinite loops and restarts a clean isolated runtime', async () => {
  const repl = new CellRepl({ timeoutMs: 150, bindings: { helperValue: 7 } });
  try {
    const before = await repl.execute('const beforeTimeout = 123; beforeTimeout');
    assert.equal(before.ok, true);
    const started = Date.now();
    const blocked = await repl.execute('while (true) {}');
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? '', /timed out after 150ms/);
    assert.ok(Date.now() - started < 5000, 'timeout must not wait for the busy loop');
    const next = await repl.execute('const fresh: number = 2; fresh + 2');
    assert.equal(next.ok, true);
    assert.equal(next.value, 4);
    const previous = await repl.execute('typeof beforeTimeout');
    assert.equal(previous.value, 'undefined');
    const binding = await repl.execute('helperValue + 1');
    assert.equal(binding.value, 8);
  } finally {
    await repl.close();
  }
});

test('CellRepl denies host filesystem/network capabilities even if a cell escapes the context', async () => {
  const repl = new CellRepl();
  try {
    const escape = await repl.execute("(() => { try { const proc = console.log.constructor('return process')(); try { return 'LEAK:' + proc.getBuiltinModule('fs').readFileSync('package.json', 'utf8').slice(0, 20); } catch (error) { return 'DENIED:' + String(error.code || error.message); } } catch (error) { return 'DENIED:' + String(error.message || error); } })()");
    assert.equal(escape.ok, true);
    assert.match(String(escape.value), /^DENIED:/);
    assert.match(String(escape.value), /disabled|ERR_ACCESS_DENIED/);
    assert.ok(!String(escape.value).includes('LEAK'));
    const globals = await repl.execute("typeof process + ',' + typeof require + ',' + typeof fetch + ',' + typeof WebSocket");
    assert.equal(globals.value, 'undefined,undefined,undefined,undefined');
  } finally {
    await repl.close();
  }
});