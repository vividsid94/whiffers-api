// Off the record games (2026-12-17): a setting at the start of a bot game
// (or on a friend invite) that keeps the game out of profile stats and in
// its own list. Help used in one is still noted, quietly, so unlocks that
// need a game without help can't be earned with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMemoryArchive } = await import('../games/archive.js');
const { profileStats } = await import('../games/profile.js');
const { parseSettings } = await import('../mp/game.js');

const USER = { id: 'u-sid', name: 'Sid', username: 'sid', displayUsername: 'Sid' };
const fakeAuth = {
  api: { getSession: async ({ headers }) => (headers.get('x-test-user') ? { user: USER } : null) },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function startServer() {
  const archive = createMemoryArchive();
  const app = express();
  app.use('/games', createGamesRouter(createFakePool(), { auth: fakeAuth, archive }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Test-User': 'u-sid' }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  return { archive, post, close: () => server.close() };
}

const finish = async (srv, offRecord) => {
  const g = await srv.post('', { mode: 'classic', opponentId: 'wally', ...(offRecord ? { offRecord: true } : {}) });
  assert.equal(g.body.state.offRecord, offRecord);
  await srv.post(`/${g.body.gameId}/cheese`, { token: g.body.token });
  await srv.post(`/${g.body.gameId}/resign`, { token: g.body.token });
  await new Promise((res) => setTimeout(res, 20));
  return g.body.gameId;
};

test('an off the record game is listed apart and left out of stats', async () => {
  const srv = await startServer();
  try {
    const counted = await finish(srv, false);
    const offId = await finish(srv, true);
    assert.deepEqual((await srv.archive.listForUser('u-sid', { offRecord: false })).map((r) => r.id), [counted]);
    assert.deepEqual((await srv.archive.listForUser('u-sid', { offRecord: true })).map((r) => r.id), [offId]);
    const lines = await srv.archive.linesForUser('u-sid');
    assert.equal(lines.length, 2);
    const stats = profileStats(lines);
    assert.equal(stats.games, 1);
    assert.equal(stats.cheeseGames, 1);
    // Help is still noted on the off-the-record game (for unlocks).
    assert.equal(lines.find((l) => l.id === offId).you.cheese, true);
  } finally { srv.close(); }
});

test('the Daily is never off the record', async () => {
  const srv = await startServer();
  try {
    const g = await srv.post('', { mode: 'daily', dailyDate: new Date().toISOString().slice(0, 10), offRecord: true });
    if (g.status === 201) assert.equal(g.body.state.offRecord, false);
  } finally { srv.close(); }
});

test('friend game settings carry offRecord', () => {
  assert.equal(parseSettings({ offRecord: true }).offRecord, true);
  assert.equal(parseSettings({}).offRecord, false);
  assert.equal(parseSettings({ offRecord: 'yes' }).offRecord, false);
});
