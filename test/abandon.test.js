// Leaving a game (mp/game.js ABANDON_MS): once it's a player's turn and
// they've had no connection to the game for 2 minutes, their opponent can
// claim the win. An idle player with the game open doesn't count as gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import WebSocket from 'ws';

const { createMultiplayer } = await import('../mp/routes.js');
const { createMemoryStore } = await import('../mp/store.js');
const { ABANDON_MS } = await import('../mp/game.js');

async function startServer() {
  let t = Date.now();
  const now = () => t;
  const mp = createMultiplayer({ store: createMemoryStore(), auth: null, isAllowedOrigin: () => true, now, rateLimits: false });
  const app = express();
  app.use('/mp', mp.router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  mp.attachSockets(server);
  const port = server.address().port;
  const sockets = [];
  return {
    base: `http://127.0.0.1:${port}/mp`,
    advance: (ms) => { t += ms; },
    // A seat with the game open: collects what it's sent.
    async open(gameId, token) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/mp/socket`, { headers: { Origin: 'http://localhost' } });
      sockets.push(ws);
      const messages = [];
      ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'watch', gameId, token }));
      await until(() => messages.some((m) => m.type === 'game'));
      return { ws, messages, close: () => new Promise((r) => { ws.on('close', r); ws.close(); }) };
    },
    close: () => { sockets.forEach((s) => s.terminate()); mp.close(); server.close(); },
  };
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function call(base, method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Seat-Token': token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

// Alice (seat 1) moves first; Bob (seat 2) is the one who may claim.
async function startGame(srv) {
  const created = await call(srv.base, 'POST', '/invites', {
    body: { settings: { mode: 'classic', minutes: 10, overtimeMinutes: 1, firstPlayer: 'creator' }, guestName: 'Alice' },
  });
  const joined = await call(srv.base, 'POST', `/invites/${created.body.code}/join`, { body: { guestName: 'Bob' } });
  return { id: created.body.gameId, alice: created.body.token, bob: joined.body.token };
}
const claim = (srv, g) => call(srv.base, 'POST', `/games/${g.id}/claim`, { token: g.bob });

test('two minutes disconnected on their turn: the opponent can claim the win', async () => {
  const srv = await startServer();
  try {
    const g = await startGame(srv);
    const alice = await srv.open(g.id, g.alice);
    const bob = await srv.open(g.id, g.bob);
    // Alice is here: nothing to claim.
    assert.equal(bob.messages.at(-1).claimInMs ?? null, null);

    await alice.close();
    await until(() => bob.messages.some((m) => m.type === 'presence' && m.opponentOnline === false));
    const told = bob.messages.findLast((m) => m.type === 'presence');
    assert.equal(told.claimInMs, ABANDON_MS);

    // Too soon.
    srv.advance(ABANDON_MS - 1000);
    const early = await claim(srv, g);
    assert.equal(early.status, 409);
    assert.equal(early.body.error, 'not_yet');
    // Alice can't claim against Bob: it's her own turn.
    assert.equal((await call(srv.base, 'POST', `/games/${g.id}/claim`, { token: g.alice })).status, 409);

    srv.advance(1000);
    const won = await claim(srv, g);
    assert.equal(won.status, 200, JSON.stringify(won.body));
    assert.equal(won.body.game.status, 'ended');
    assert.equal(won.body.game.state.endReason, 'abandoned');
    // Ended exactly like a resignation by Alice.
    assert.equal((await claim(srv, g)).status, 410);
  } finally { srv.close(); }
});

test('an idle player with the game open is not gone, however long', async () => {
  const srv = await startServer();
  try {
    const g = await startGame(srv);
    await srv.open(g.id, g.alice);
    await srv.open(g.id, g.bob);
    srv.advance(ABANDON_MS * 3);
    assert.equal((await claim(srv, g)).body.error, 'not_yet');
  } finally { srv.close(); }
});

test('coming back resets it; the two minutes only count on their own turn', async () => {
  const srv = await startServer();
  try {
    const g = await startGame(srv);
    let alice = await srv.open(g.id, g.alice);
    await srv.open(g.id, g.bob);
    await alice.close();
    srv.advance(ABANDON_MS - 5000);
    // Back just in time, then gone again: the clock starts over.
    alice = await srv.open(g.id, g.alice);
    await alice.close();
    srv.advance(10_000);
    assert.equal((await claim(srv, g)).body.error, 'not_yet');
    srv.advance(ABANDON_MS);
    assert.equal((await claim(srv, g)).status, 200);
  } finally { srv.close(); }
});
