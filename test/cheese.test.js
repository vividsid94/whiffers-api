// Cheese games (games/cheese.js): opening help mid-game marks the game, the
// mark shows to both sides, is saved with the finished game, and is counted
// on the profile. Nothing changes once a game is over.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { markCheese, cheesed } = await import('../games/cheese.js');
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMultiplayer } = await import('../mp/routes.js');
const { createMemoryStore } = await import('../mp/store.js');
const { summaryFor } = await import('../games/archive.js');
const { profileStats } = await import('../games/profile.js');

async function listen(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  return { server, port: server.address().port };
}

async function call(url, method, { headers = {}, body } = {}) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

test('markCheese: marks a seat once, and never after the game ends', () => {
  const state = { ended: false };
  const marked = markCheese(state, 1);
  assert.equal(cheesed(marked, 1), true);
  assert.equal(cheesed(marked, 2), false);
  assert.equal(markCheese(marked, 1), marked); // already cheese: unchanged
  const over = { ended: true };
  assert.equal(markCheese(over, 1), over);
});

test('against a bot: the game becomes cheese, and stays as it was once over', async () => {
  const app = express();
  app.use('/games', createGamesRouter(createFakePool()));
  const { server, port } = await listen(app);
  const base = `http://127.0.0.1:${port}/games`;
  try {
    const created = await call(base, 'POST', { body: { mode: 'classic', opponentId: 'wally' } });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.state.cheese, { you: false, opponent: false });
    const auth = { 'X-Game-Token': created.body.token };
    const id = created.body.gameId;

    assert.deepEqual((await call(`${base}/${id}/cheese`, 'POST', { headers: auth, body: {} })).body, { cheese: true });
    assert.equal((await call(`${base}/${id}`, 'GET', { headers: auth })).body.state.cheese.you, true);
    // Without the game's token: not found.
    assert.equal((await call(`${base}/${id}/cheese`, 'POST', { body: {} })).status, 404);

    // Cheese doesn't move the version on: the browser's next move (with the
    // version it last saw) still lands, and the mark survives it.
    // (A game where you move first, so the pass needs no bot.)
    let mine;
    for (let i = 0; i < 40 && !mine; i++) {
      const g = await call(base, 'POST', { body: { mode: 'classic', opponentId: 'wally' } });
      if (!g.body.state.botPending) mine = g.body;
    }
    assert.ok(mine, 'no game where the player moves first');
    const mineAuth = { 'X-Game-Token': mine.token };
    await call(`${base}/${mine.gameId}/cheese`, 'POST', { headers: mineAuth, body: {} });
    const pass = await call(`${base}/${mine.gameId}/pass`, 'POST', { headers: mineAuth, body: { clientMoveId: '00000000-0000-4000-8000-000000000001', expectedVersion: mine.state.version, deferBot: true } });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.state.cheese.you, true);

    // A fresh game, finished without help: opening help afterwards doesn't count.
    const clean = await call(base, 'POST', { body: { mode: 'classic', opponentId: 'wally' } });
    const cleanAuth = { 'X-Game-Token': clean.body.token };
    await call(`${base}/${clean.body.gameId}/resign`, 'POST', { headers: cleanAuth, body: {} });
    assert.deepEqual((await call(`${base}/${clean.body.gameId}/cheese`, 'POST', { headers: cleanAuth, body: {} })).body, { cheese: false });
  } finally { server.close(); }
});

test('in a friend game: the opponent sees who cheesed', async () => {
  const mp = createMultiplayer({ store: createMemoryStore(), auth: null, isAllowedOrigin: () => true, rateLimits: false });
  const app = express();
  app.use('/mp', mp.router);
  const { server, port } = await listen(app);
  const base = `http://127.0.0.1:${port}/mp`;
  try {
    const created = await call(`${base}/invites`, 'POST', { body: { settings: { mode: 'classic', minutes: 10, overtimeMinutes: 1 }, guestName: 'Alice' } });
    const joined = await call(`${base}/invites/${created.body.code}/join`, 'POST', { body: { guestName: 'Bob' } });
    const id = created.body.gameId;
    const bob = { 'X-Seat-Token': joined.body.token };
    const alice = { 'X-Seat-Token': created.body.token };

    const marked = await call(`${base}/games/${id}/cheese`, 'POST', { headers: bob, body: {} });
    assert.equal(marked.status, 200);
    assert.deepEqual(marked.body.game.state.cheese, { you: true, opponent: false });
    const aliceView = await call(`${base}/games/${id}`, 'GET', { headers: alice });
    assert.deepEqual(aliceView.body.game.state.cheese, { you: false, opponent: true });
  } finally { mp.close(); server.close(); }
});

test('saved games and profiles carry the cheese', () => {
  const record = {
    id: 'g1', source: 'mp', mode: 'classic', lexicon: 'NWL23', endedAt: 1,
    seats: { 1: { userId: 'u1', name: 'Alice' }, 2: { userId: 'u2', name: 'Bob' } },
    state: { history: [], endReason: 'standard', final: { player1Score: 300, player2Score: 280, winner: 'player' }, cheese: { 2: true } },
  };
  const alices = summaryFor(record, 'u1');
  const bobs = summaryFor(record, 'u2');
  assert.deepEqual([alices.you.cheese, alices.them.cheese], [false, true]);
  assert.deepEqual([bobs.you.cheese, bobs.them.cheese], [true, false]);
  assert.equal(profileStats([bobs, { ...bobs, you: { ...bobs.you, cheese: false } }], Date.now()).cheeseGames, 1);
});
