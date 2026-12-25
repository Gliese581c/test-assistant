import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DwellSampler, createBrowserHelpers, parseDwellPolicy } from '../src/index.ts';

test('dwell sampler supports reproducible uniform and bounded lognormal draws', () => {
  const uniform = new DwellSampler({ type: 'uniform', minMs: 800, maxMs: 2500 }, 123);
  const repeated = new DwellSampler({ type: 'uniform', minMs: 800, maxMs: 2500 }, 123);
  const first = Array.from({ length: 20 }, () => uniform.sample());
  const second = Array.from({ length: 20 }, () => repeated.sample());
  assert.deepEqual(first, second);
  assert.equal(first.every((item) => item.ms >= 800 && item.ms <= 2500 && item.seed === 123), true);
  assert.equal(new Set(first.map((item) => item.ms)).size > 1, true);
  assert.deepEqual(first.map((item) => item.sampleIndex), Array.from({ length: 20 }, (_, index) => index + 1));
  const otherSeed = new DwellSampler({ type: 'uniform', minMs: 800, maxMs: 2500 }, 124);
  assert.notDeepEqual(Array.from({ length: 20 }, () => otherSeed.sample().ms), first.map((item) => item.ms));

  const lognormal = new DwellSampler({ type: 'lognormal', medianMs: 1000, sigma: 0.5, minMs: 200, maxMs: 5000 }, 7);
  const lognormalRepeated = new DwellSampler({ type: 'lognormal', medianMs: 1000, sigma: 0.5, minMs: 200, maxMs: 5000 }, 7);
  const drawn = Array.from({ length: 50 }, () => lognormal.sample().ms);
  assert.deepEqual(drawn, Array.from({ length: 50 }, () => lognormalRepeated.sample().ms));
  assert.equal(drawn.every((ms) => Number.isInteger(ms) && ms >= 200 && ms <= 5000), true);
  assert.equal(new Set(drawn).size > 1, true);
  assert.throws(() => parseDwellPolicy({ type: 'uniform', minMs: -1, maxMs: 4 }), /minMs/i);
  assert.throws(() => parseDwellPolicy({ type: 'normal', meanMs: 10 }), /uniform or lognormal/);
  assert.throws(() => parseDwellPolicy({ type: 'uniform', minMs: 10, maxMs: 5 }), /maxMs/i);
  assert.throws(() => parseDwellPolicy({ type: 'lognormal', medianMs: 1000, sigma: 0 }), /sigma/i);
  assert.equal(parseDwellPolicy(null), undefined);
});

function fakeKernel() {
  return {
    async navigate(url) { return { url, title: 'Demo' }; },
    async evaluate(expression) {
      if (expression.includes('getBoundingClientRect')) return { ok: true, x: 10, y: 20 };
      if (expression.includes('dispatchEvent')) return { ok: true };
      if (expression === 'document.title') return 'Demo';
      throw new Error('unexpected expression');
    },
    async command() { return {}; },
    async screenshot() { return new Uint8Array([1, 2, 3]); },
    async ax() { return []; },
    async close() {},
  };
}

test('browser helpers log semantic actions with user-safe fields and auto-dwell samples', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-assistant-actions-'));
  try {
    const events = [];
    const sampler = new DwellSampler({ type: 'uniform', minMs: 5, maxMs: 5 }, 99);
    const browser = createBrowserHelpers({ kernel: fakeKernel(), artifactDir: dir, onAction: (record) => events.push(record), dwell: sampler });
    const location = await browser.goto('http://alice:topsecret@127.0.0.1:3000/demo/path?token=query-secret#frag');
    assert.equal(location.url.includes('topsecret'), true);
    assert.equal(await browser.fill('#password', 'very-secret-password'), true);
    assert.equal(await browser.click('#submit'), true);
    const manual = await browser.dwell('read page');
    assert.equal(manual.ms, 5);
    assert.equal(manual.sampleIndex, 4);
    assert.deepEqual(events.map((event) => event.action), ['goto', 'dwell', 'fill', 'dwell', 'click', 'dwell', 'dwell']);
    assert.equal(events[0].target, 'http://127.0.0.1:3000/demo/path');
    assert.equal(events[2].target, '#password');
    assert.deepEqual(events[2].detail, { valueLength: 20 });
    assert.deepEqual(events[6].detail, { sampledMs: 5, seed: 99, sampleIndex: 4, distribution: 'uniform' });
    assert.equal(events.filter((event) => event.action === 'dwell').every((event) => event.target === 'goto' || event.target === 'fill' || event.target === 'click' || event.target === 'read page'), true);
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes('topsecret'), false);
    assert.equal(serialized.includes('query-secret'), false);
    assert.equal(serialized.includes('very-secret-password'), false);
    assert.equal(events.every((event) => typeof event.ts === 'string' && !Number.isNaN(Date.parse(event.ts)) && event.durationMs >= 0), true);
    assert.equal(events[2].durationMs >= 0, true);

    const plain = createBrowserHelpers({ kernel: fakeKernel(), artifactDir: dir });
    await assert.rejects(() => plain.dwell(), /not configured/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
