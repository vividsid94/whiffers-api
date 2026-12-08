// Games against a bot that a signed-in player walks away from end as
// 'abandoned' ("Left the game") and are saved to the profile, so leaving
// can't dodge a loss (games/abandoned.js). Signed-out games are left alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { finishAbandonedGames, IDLE_MINUTES } = await import('../games/abandoned.js');
const { createMemoryArchive } = await import('../games/archive.js');

const USER = { id: 'u-sid', name: 'Sid', username: 'sid', displayUsername: 'Sid' };
const fakeAuth = {
  api: { getSession: async ({ headers }) => (headers.get('x-test-user') ? { user: USER } : null) },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function startServer() {
  const pool = createFakePool();
  const archive = createMemoryArchive();
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = async (path, body, signedIn = false) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(signedIn ? { 'X-Test-User': 'u-sid' } : {}) }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  return { pool, archive, post, close: () => server.close() };
}

test('starting another game mid-game: the old one ends as "Left the game"', async () => {
  const srv = await startServer();
  try {
    const g = await srv.post('', { mode: 'classic', opponentId: 'wally' }, true);
    const r = await srv.post(`/${g.body.gameId}/resign`, { token: g.body.token, reason: 'abandoned' });
    assert.equal(r.body.state.ended, true);
    assert.equal(r.body.state.endReason, 'abandoned');
    await new Promise((res) => setTimeout(res, 20));
    const lines = await srv.archive.linesForUser('u-sid');
    assert.deepEqual(lines.map((l) => [l.endReason, l.result]), [['abandoned', 'loss']]);
  } finally { srv.close(); }
});

test('games without a clock: the sweep finishes idle games of signed-in players only, and leaves fresh ones', async () => {
  const srv = await startServer();
  try {
    const mine = await srv.post('', { mode: 'classic', opponentId: 'wally' }, true);
    const fresh = await srv.post('', { mode: 'classic', opponentId: 'wally' }, true);
    const guest = await srv.post('', { mode: 'classic', opponentId: 'wally' });
    // Games from before the server clock (no clock): only those get the idle rule now.
    for (const g of [mine, fresh, guest]) delete srv.pool.rows.get(g.body.gameId).state.clock;
    // Backdate two of them past the idle limit.
    const old = Date.now() - (IDLE_MINUTES + 5) * 60_000;
    srv.pool.rows.get(mine.body.gameId).updated_at = old;
    srv.pool.rows.get(guest.body.gameId).updated_at = old;

    assert.equal(await finishAbandonedGames(srv.pool, srv.archive), 1);
    const row = (id) => srv.pool.rows.get(id);
    assert.equal(row(mine.body.gameId).status, 'ended');
    assert.equal(row(mine.body.gameId).state.endReason, 'abandoned');
    assert.equal(row(fresh.body.gameId).status, 'active'); // still being played
    assert.equal(row(guest.body.gameId).status, 'active'); // signed out: untouched
    await new Promise((res) => setTimeout(res, 20));
    assert.equal((await srv.archive.linesForUser('u-sid')).length, 1);
    // Running again finds nothing new.
    assert.equal(await finishAbandonedGames(srv.pool, srv.archive), 0);
  } finally { srv.close(); }
});
