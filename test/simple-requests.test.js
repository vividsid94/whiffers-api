// "Simple" requests: the browser sends JSON labelled text/plain, with the
// game's key in the body instead of a custom header, so it needn't ask the
// server first (no CORS preflight). And because any site can send a simple
// request, a sign-in cookie only counts from the Whiffers sites.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMultiplayer } = await import('../mp/routes.js');
const { createMemoryStore } = await import('../mp/store.js');

async function listen(app) {
  return new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
}

// Exactly what the browser sends now: a string body, text/plain, no custom headers.
async function simple(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headers }, body: JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json() };
}

test('bot games: create, load and mark cheese with plain-text bodies and the key in the body', async () => {
  const app = express();
  app.use('/games', createGamesRouter(createFakePool()));
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}/games`;
  try {
    const created = await simple(base, { mode: 'classic', opponentId: 'wally' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { gameId, token } = created.body;

    const loaded = await simple(`${base}/${gameId}/load`, { token });
    assert.equal(loaded.status, 200);
    assert.equal(loaded.body.state.gameId, gameId);
    // Wrong or missing key: the same 404 as before.
    assert.equal((await simple(`${base}/${gameId}/load`, { token: 'x'.repeat(40) })).status, 404);
    assert.equal((await simple(`${base}/${gameId}/load`, {})).status, 404);

    assert.deepEqual((await simple(`${base}/${gameId}/cheese`, { token })).body, { cheese: true });
    assert.equal((await simple(`${base}/${gameId}/resign`, { token })).body.state.ended, true);
    // The header form still works (older pages).
    const viaHeader = await fetch(`${base}/${gameId}`, { headers: { 'X-Game-Token': token } }).then((r) => r.json());
    assert.equal(viaHeader.state.ended, true);
  } finally { server.close(); }
});

test('friend games: invite, join and load with plain-text bodies and the seat key in the body', async () => {
  const mp = createMultiplayer({ store: createMemoryStore(), auth: null, isAllowedOrigin: () => true, rateLimits: false });
  const app = express();
  app.use('/mp', mp.router);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}/mp`;
  try {
    const created = await simple(`${base}/invites`, { settings: { mode: 'classic', minutes: 10, overtimeMinutes: 1 }, guestName: 'Alice' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    // Joining your own invite is still caught with the key in the body.
    assert.equal((await simple(`${base}/invites/${created.body.code}/join`, { guestName: 'Al', token: created.body.token })).status, 409);
    const joined = await simple(`${base}/invites/${created.body.code}/join`, { guestName: 'Bob' });
    assert.equal(joined.status, 200);

    const loaded = await simple(`${base}/games/${created.body.gameId}/load`, { token: joined.body.token });
    assert.equal(loaded.status, 200);
    assert.equal(loaded.body.game.seat, 2);
    assert.equal((await simple(`${base}/games/${created.body.gameId}/load`, { token: 'nope' })).status, 404);
  } finally { mp.close(); server.close(); }
});

test('a sign-in cookie sent from another website is ignored', async () => {
  const user = { id: 'u-alice', name: 'Alice', username: 'alice', displayUsername: 'Alice' };
  const auth = {
    api: { getSession: async ({ headers }) => (headers.get('x-test-user') ? { user } : null) },
    $context: Promise.resolve({ adapter: { findOne: async () => null, findMany: async () => [] } }),
  };
  const mp = createMultiplayer({ store: createMemoryStore(), auth, isAllowedOrigin: () => true, rateLimits: false });
  const app = express();
  app.use('/mp', mp.router);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}/mp`;
  const asAlice = (origin) => fetch(`${base}/people`, { headers: { 'X-Test-User': 'u-alice', ...(origin ? { Origin: origin } : {}) } }).then((r) => r.status);
  try {
    // From a Whiffers site (local dev allows localhost) or with no Origin (not a browser): signed in.
    assert.equal(await asAlice('http://localhost:5176'), 200);
    assert.equal(await asAlice(null), 200);
    // From anywhere else: treated as signed out.
    assert.equal(await asAlice('https://evil.example'), 401);
  } finally { mp.close(); server.close(); }
});
