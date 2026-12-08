// A resign sent with reason 'abandoned' (what the browser sent before games
// could be kept going - an old page may still send it) ends the game as
// "Left the game" and saves it to the profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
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
