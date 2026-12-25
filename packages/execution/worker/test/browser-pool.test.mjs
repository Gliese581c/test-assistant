import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserPool, DEFAULT_MAX_SESSIONS, PoolClosedError, parseMaxSessions } from '../src/index.ts';

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createFakeSession(sessionId) {
  const stats = { closeCalls: 0 };
  return {
    sessionId,
    stats,
    async close() {
      stats.closeCalls += 1;
    },
  };
}

test('BrowserPool defaults to two sessions, queues FIFO and hands released slots to waiters', async () => {
  const pending = [];
  const resolvers = [];
  const pool = new BrowserPool({
    opener: (sessionId) => new Promise((resolve) => {
      pending.push(sessionId);
      resolvers.push(() => resolve(createFakeSession(sessionId)));
    }),
  });
  assert.equal(pool.status().maxSessions, DEFAULT_MAX_SESSIONS);
  assert.equal(DEFAULT_MAX_SESSIONS, 2);

  const p1 = pool.open();
  const p2 = pool.open();
  const p3 = pool.open();
  let p3Resolved = false;
  void p3.then(() => { p3Resolved = true; }, () => { p3Resolved = true; });
  await tick();
  assert.deepEqual(pending, ['session-1', 'session-2']);
  let status = pool.status();
  assert.equal(status.maxSessions, 2);
  assert.equal(status.active, 2);
  assert.equal(status.waiting, 1);
  assert.deepEqual(status.sessions.map((session) => session.sessionId), ['session-1', 'session-2']);
  assert.equal(status.sessions.every((session) => typeof session.createdAt === 'string' && !Number.isNaN(Date.parse(session.createdAt))), true);

  resolvers[0]();
  const s1 = await p1;
  assert.equal(s1.sessionId, 'session-1');
  assert.equal(s1.value.sessionId, 'session-1');
  resolvers[1]();
  const s2 = await p2;
  assert.equal(s2.sessionId, 'session-2');
  await tick();
  assert.equal(p3Resolved, false);
  assert.deepEqual(pending, ['session-1', 'session-2']);
  status = pool.status();
  assert.equal(status.active, 2);
  assert.equal(status.waiting, 1);

  await s1.close();
  await tick();
  assert.deepEqual(pending, ['session-1', 'session-2', 'session-3']);
  assert.equal(p3Resolved, false);
  status = pool.status();
  assert.equal(status.active, 2);
  assert.equal(status.waiting, 0);
  assert.deepEqual(status.sessions.map((session) => session.sessionId), ['session-2', 'session-3']);
  assert.equal(s1.value.stats.closeCalls, 1);

  resolvers[2]();
  const s3 = await p3;
  assert.equal(p3Resolved, true);
  assert.equal(s3.sessionId, 'session-3');
  assert.equal(s3.value.sessionId, 'session-3');

  await s2.close();
  await s3.close();
  status = pool.status();
  assert.equal(status.active, 0);
  assert.equal(status.waiting, 0);
  assert.deepEqual(status.sessions, []);
  assert.equal(s2.value.stats.closeCalls, 1);
  assert.equal(s3.value.stats.closeCalls, 1);
  await pool.shutdown();
});

test('BrowserPool releases a slot when startup fails and lets the next waiter proceed', async () => {
  let attempts = 0;
  const pool = new BrowserPool({
    maxSessions: 1,
    opener: async (sessionId) => {
      attempts += 1;
      if (attempts === 1) {
        await tick();
        throw new Error('launch failed');
      }
      return createFakeSession(sessionId);
    },
  });
  const first = pool.open();
  const second = pool.open();
  await assert.rejects(first, /launch failed/);
  const secondSession = await second;
  assert.equal(secondSession.sessionId, 'session-2');
  let status = pool.status();
  assert.equal(status.active, 1);
  assert.equal(status.waiting, 0);
  assert.deepEqual(status.sessions.map((session) => session.sessionId), ['session-2']);
  await secondSession.close();
  const third = await pool.open();
  assert.equal(third.sessionId, 'session-3');
  await third.close();
  status = pool.status();
  assert.equal(status.active, 0);
  assert.equal(status.waiting, 0);
  await pool.shutdown();
});

test('Pooled session close is idempotent and never releases a slot twice', async () => {
  const sessions = [];
  const pool = new BrowserPool({
    maxSessions: 1,
    opener: async (sessionId) => {
      await tick();
      const session = createFakeSession(sessionId);
      sessions.push(session);
      return session;
    },
  });
  const s1 = await pool.open();
  await Promise.all([s1.close(), s1.close(), s1.close()]);
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(pool.status().active, 0);

  const s2 = await pool.open();
  let thirdResolved = false;
  const s3Promise = pool.open();
  void s3Promise.then(() => { thirdResolved = true; }, () => { thirdResolved = true; });
  await tick();
  assert.equal(pool.status().active, 1);
  assert.equal(pool.status().waiting, 1);
  assert.equal(thirdResolved, false);
  await s1.close();
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(thirdResolved, false);

  await s2.close();
  const s3 = await s3Promise;
  assert.equal(s3.sessionId, 'session-3');
  assert.equal(pool.status().active, 1);
  assert.equal(pool.status().waiting, 0);
  await s3.close();
  assert.equal(pool.status().active, 0);
  assert.equal(sessions[1].stats.closeCalls, 1);
  assert.equal(sessions[2].stats.closeCalls, 1);
  await pool.shutdown();
});

test('BrowserPool shutdown rejects queued waiters and closes sessions that are still starting', async () => {
  const resolvers = [];
  const created = [];
  const sessions = [];
  const pool = new BrowserPool({
    maxSessions: 2,
    opener: (sessionId) => new Promise((resolve) => {
      created.push(sessionId);
      resolvers.push(() => {
        const session = createFakeSession(sessionId);
        sessions.push(session);
        resolve(session);
      });
    }),
  });
  const p1 = pool.open();
  const p2 = pool.open();
  const p3 = pool.open();
  await tick();
  assert.deepEqual(created, ['session-1', 'session-2']);
  const shutdownPromise = pool.shutdown();
  await assert.rejects(p3, (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
  assert.equal(pool.status().waiting, 0);
  await assert.rejects(pool.open(), (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');

  resolvers[0]();
  resolvers[1]();
  await assert.rejects(p1, (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
  await assert.rejects(p2, (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
  await shutdownPromise;
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(sessions[1].stats.closeCalls, 1);
  const status = pool.status();
  assert.equal(status.active, 0);
  assert.equal(status.waiting, 0);
  assert.equal(status.sessions.length, 0);
  await pool.shutdown();
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(sessions[1].stats.closeCalls, 1);
});

test('BrowserPool shutdown closes established sessions once and refuses new opens', async () => {
  const sessions = [];
  const pool = new BrowserPool({
    opener: async (sessionId) => {
      const session = createFakeSession(sessionId);
      sessions.push(session);
      return session;
    },
  });
  const s1 = await pool.open();
  const s2 = await pool.open();
  await pool.shutdown();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(sessions[1].stats.closeCalls, 1);
  await s1.close();
  assert.equal(sessions[0].stats.closeCalls, 1);
  assert.equal(pool.status().active, 0);
  await assert.rejects(pool.open(), (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
});

test('BrowserPool rejects invalid maxSessions and parseMaxSessions falls back to the default', async () => {
  assert.equal(parseMaxSessions(undefined), 2);
  assert.equal(parseMaxSessions('4'), 4);
  assert.equal(parseMaxSessions(' 3 '), 3);
  assert.equal(parseMaxSessions('0'), 2);
  assert.equal(parseMaxSessions('-1'), 2);
  assert.equal(parseMaxSessions('abc'), 2);
  assert.equal(parseMaxSessions(''), 2);
  assert.equal(parseMaxSessions('2.5'), 2);
  assert.throws(
    () => new BrowserPool({ maxSessions: 0, opener: async () => ({ close: async () => undefined }) }),
    /positive integer/,
  );
})

test('BrowserPool shutdown surfaces a close failure from a session that finished starting', async () => {
  let resolveOpener = () => undefined;
  const pool = new BrowserPool({
    maxSessions: 1,
    opener: () => new Promise((resolve) => { resolveOpener = resolve; }),
  });
  const opening = pool.open();
  await tick();
  const shutdown = pool.shutdown();
  const shutdownRejected = assert.rejects(shutdown, (error) => {
    return error instanceof AggregateError
      && error.errors.some((item) => item instanceof Error && item.message === 'close boom');
  });
  const openingRejected = assert.rejects(opening, (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
  resolveOpener({ close: async () => { throw new Error('close boom'); } });
  await openingRejected;
  await shutdownRejected;
  assert.equal(pool.status().active, 0);
  assert.equal(pool.status().waiting, 0);
});
test('BrowserPool updates maxSessions live without closing active sessions', async () => {
  let closeCalls = 0;
  const pool = new BrowserPool({
    maxSessions: 1,
    opener: async () => ({ close: async () => { closeCalls += 1; } }),
  });
  const first = await pool.open();
  const second = pool.open();
  const third = pool.open();
  await tick();
  assert.equal(pool.status().maxSessions, 1);
  assert.equal(pool.status().active, 1);
  assert.equal(pool.status().waiting, 2);

  pool.setMaxSessions(3);
  const [a, b] = await Promise.all([second, third]);
  assert.equal(pool.status().maxSessions, 3);
  assert.equal(pool.status().active, 3);
  assert.equal(pool.status().waiting, 0);

  pool.setMaxSessions(1);
  assert.equal(pool.status().maxSessions, 1);
  assert.equal(pool.status().active, 3);
  assert.equal(closeCalls, 0);
  const fourth = pool.open();
  await tick();
  assert.equal(pool.status().waiting, 1);
  await a.close();
  await tick();
  assert.equal(pool.status().waiting, 1);
  assert.equal(pool.status().active, 2);
  await first.close();
  await tick();
  assert.equal(pool.status().waiting, 1);
  assert.equal(pool.status().active, 1);
  await b.close();
  const last = await fourth;
  assert.equal(pool.status().waiting, 0);
  assert.equal(pool.status().active, 1);
  assert.equal(closeCalls, 3);

  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => pool.setMaxSessions(bad), /positive integer/);
  }
  assert.equal(pool.status().maxSessions, 1);
  await last.close();
  assert.equal(pool.status().active, 0);
  await pool.shutdown();
  assert.throws(() => pool.setMaxSessions(2), (error) => error instanceof PoolClosedError && error.code === 'POOL_CLOSED');
});
