// Signed-in players' games against a bot (routes.js): picked back up by
// sign-in on any device, listed under "Your games", at most 3 at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter, MAX_ACTIVE_GAMES } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMemoryArchive } = await import('../games/archive.js');
const { playOverdueBotTurns } = await import('../games/abandoned.js');
const { MINUTE } = await import('../mp/clock.js');

const USERS = {
  'u-sid': { id: 'u-sid', name: 'Sid', username: 'sid', displayUsername: 'Sid' },
  'u-amy': { id: 'u-amy', name: 'Amy', username: 'amy', displayUsername: 'Amy' },
};
const fakeAuth = {
  api: { getSession: async ({ headers }) => { const u = USERS[headers.get('x-test-user')]; return u ? { user: u } : null; } },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function startServer() {
  const pool = createFakePool();
  const archive = createMemoryArchive();
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const call = async (method, path, body, user = 'u-sid') => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'text/plain', ...(user ? { 'X-Test-User': user } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json() };
  };
  const create = (user = 'u-sid', opts = {}) => call('POST', '', { mode: 'classic', opponentId: 'wally', ...opts }, user);
  return { pool, archive, call, create, close: () => server.close() };
}

test('your own game opens by sign-in alone; nobody else\'s does', async () => {
  const srv = await startServer();
  try {
    const g = (await srv.create()).body;
    const mine = await srv.call('POST', `/${g.gameId}/load`, {});
    assert.equal(mine.status, 200);
    assert.equal(mine.body.state.gameId, g.gameId);
    assert.equal((await srv.call('POST', `/${g.gameId}/load`, {}, 'u-amy')).status, 404);
    assert.equal((await srv.call('POST', `/${g.gameId}/load`, {}, null)).status, 404);
    // The token still works on its own.
    assert.equal((await srv.call('POST', `/${g.gameId}/load`, { token: g.token }, null)).status, 200);
    // A guest's game has no owner: token only.
    const guest = (await srv.create(null)).body;
    assert.equal((await srv.call('POST', `/${guest.gameId}/load`, {})).status, 404);
  } finally { srv.close(); }
});

test('"Your games" lists your games still going, with your clock', async () => {
  const srv = await startServer();
  try {
    assert.equal((await srv.call('GET', '/mine', undefined, null)).status, 401);
    const a = (await srv.create()).body;
    const b = (await srv.create('u-sid', { opponentId: 'diana' })).body;
    await srv.create('u-amy');
    const { body } = await srv.call('GET', '/mine');
    assert.equal(body.max, 3);
    assert.deepEqual(body.games.map((x) => x.gameId), [a.gameId, b.gameId]);
    const first = body.games[0];
    assert.equal(first.mode, 'classic');
    assert.equal(first.opponentId, 'wally');
    assert.equal(first.clock.initialMs, 20 * MINUTE);
    assert.equal(typeof first.yourTurn, 'boolean');
  } finally { srv.close(); }
});

test(`at most ${MAX_ACTIVE_GAMES} games at once; one running out of time frees a slot`, async () => {
  const srv = await startServer();
  try {
    const games = [];
    for (let i = 0; i < MAX_ACTIVE_GAMES; i++) games.push((await srv.create()).body);
    const fourth = await srv.create();
    assert.equal(fourth.status, 409);
    assert.equal(fourth.body.error, 'too_many_games');
    assert.match(fourth.body.reason, /3 games going/);
    // Someone else, and guests, aren't affected.
    assert.equal((await srv.create('u-amy')).status, 201);
    assert.equal((await srv.create(null)).status, 201);
    // Run one out of time (on your turn): it ends, and there's room again.
    const row = [...srv.pool.rows.values()].find((r) => games.some((g) => g.gameId === r.id) && r.state.currentPlayer === 1);
    if (row) {
      row.state.clock.turnStartedAt -= 30 * MINUTE;
      assert.equal((await srv.create()).status, 201);
      assert.equal(srv.pool.rows.get(row.id).state.endReason, 'timeout');
    }
  } finally { srv.close(); }
});

test('Wally\'s overdue reply waits if he can\'t be reached, and is never played early', async () => {
  const srv = await startServer();
  const realFetch = globalThis.fetch;
  try {
    let g;
    for (let i = 0; i < 40; i++) { g = (await srv.create()).body; if (g.state.botPending) break; }
    if (!g.state.botPending) return; // never won the toss - nothing to check
    const row = srv.pool.rows.get(g.gameId);
    // Just created: not overdue yet.
    assert.equal(await playOverdueBotTurns(srv.pool, srv.archive), 0);
    row.updated_at -= 60_000;
    globalThis.fetch = async () => { throw new Error('Go unreachable'); };
    const quiet = console.error; console.error = () => {};
    try {
      assert.equal(await playOverdueBotTurns(srv.pool, srv.archive), 0);
    } finally { console.error = quiet; }
    assert.equal(srv.pool.rows.get(g.gameId).version, 0);
  } finally { globalThis.fetch = realFetch; srv.close(); }
});
