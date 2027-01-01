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
    // As a guest: no 3-game cap to run into while waiting for Wally to win the toss.
    for (let i = 0; i < 40; i++) { g = (await srv.create(null)).body; if (g.state.botPending) break; }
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

// Friend games (mp/) share the 3 slots and show in "Your games" too.
test('friend games and open invites count toward the 3 and are listed', async () => {
  const { createMemoryStore } = await import('../mp/store.js');
  const { createInvite, joinInvite, parseSettings } = await import('../mp/game.js');
  const { createSlots } = await import('../games/slots.js');
  const pool = createFakePool();
  const mpStore = createMemoryStore();
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive: createMemoryArchive(), slots: createSlots({ gamesPool: pool, mpStore }) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const call = (method, path, body) => fetch(base + path, {
    method, headers: { 'Content-Type': 'text/plain', 'X-Test-User': 'u-sid' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const settings = parseSettings({ mode: 'classic', minutes: 10, overtimeMinutes: 1 });
    const sid = { userId: 'u-sid', name: 'sid', guest: false };
    // A game with Amy, and an open invite.
    const a = createInvite({ settings, creator: sid, now: Date.now() });
    await mpStore.insert(a.game);
    const fresh = await mpStore.get(a.game.id);
    await mpStore.save((await joinInvite(fresh, { userId: 'u-amy', name: 'amy', guest: false }, Date.now())).game, fresh.version);
    const b = createInvite({ settings: { ...settings, mode: 'inch' }, creator: sid, now: Date.now() });
    await mpStore.insert(b.game);

    const mine = (await call('GET', '/mine')).body;
    const kinds = mine.games.map((g) => g.kind).sort();
    assert.deepEqual(kinds, ['invite', 'mp']);
    const friend = mine.games.find((g) => g.kind === 'mp');
    assert.equal(friend.opponentName, 'amy');
    assert.equal(typeof friend.clock.player1Ms, 'number');
    assert.equal(mine.games.find((g) => g.kind === 'invite').code, b.game.code);
    // Each is listed under its own mode.
    assert.deepEqual(mine.games.map((g) => [g.kind, g.mode]).sort(), [['invite', 'inch'], ['mp', 'classic']]);

    // Two friend slots used: one bot game fits, a second doesn't.
    assert.equal((await call('POST', '', { mode: 'classic', opponentId: 'wally' })).status, 201);
    const over = await call('POST', '', { mode: 'classic', opponentId: 'wally' });
    assert.equal(over.status, 409);
    assert.equal(over.body.error, 'too_many_games');
  } finally { server.close(); }
});

test('an unfinished Daily is listed apart from your games and takes no slot', async () => {
  const srv = await startServer();
  try {
    const d = (await srv.create('u-sid', { mode: 'daily', dailyDate: '2026-10-15' })).body;
    let { body } = await srv.call('GET', '/mine');
    assert.deepEqual(body.games, []);
    assert.deepEqual(body.dailies.map((x) => [x.gameId, x.mode, x.dailyDate]), [[d.gameId, 'daily', '2026-10-15']]);
    assert.ok(body.dailies[0].clock);
    for (let i = 0; i < MAX_ACTIVE_GAMES; i++) assert.equal((await srv.create()).status, 201);
    assert.equal((await srv.create()).status, 409);
    assert.deepEqual((await srv.call('GET', '/mine', undefined, 'u-amy')).body.dailies, []);
    // Out of time: over, and off the list.
    const row = srv.pool.rows.get(d.gameId);
    row.state.currentPlayer = 1;
    row.state.clock = { ...row.state.clock, turnStartedAt: Date.now() - 24 * 60 * MINUTE };
    ({ body } = await srv.call('GET', '/mine'));
    assert.deepEqual(body.dailies, []);
    assert.equal(row.state.endReason, 'timeout');
  } finally { srv.close(); }
});

test('the Daily: starting it again goes back to the one still going', async () => {
  const srv = await startServer();
  const daily = (user, dailyDate = '2026-10-15') => srv.create(user, { mode: 'daily', dailyDate });
  try {
    const first = await daily('u-sid');
    assert.equal(first.status, 201);
    assert.equal(first.body.state.replay, false);
    const again = await daily('u-sid');
    assert.equal(again.status, 200);
    assert.equal(again.body.gameId, first.body.gameId);
    // Another day, another player and guests get their own.
    assert.equal((await daily('u-sid', '2026-10-16')).status, 201);
    assert.equal((await daily('u-amy')).status, 201);
    assert.equal((await daily(null)).status, 201);
    assert.equal((await daily(null)).status, 201);
    // Out of time: it ends as a loss on time, and a new one is a replay.
    const row = srv.pool.rows.get(first.body.gameId);
    row.state.currentPlayer = 1;
    row.state.clock = { ...row.state.clock, turnStartedAt: Date.now() - 24 * 60 * MINUTE };
    const next = await daily('u-sid');
    assert.equal(next.status, 201);
    assert.equal(next.body.state.replay, true);
    assert.equal(row.state.endReason, 'timeout');
  } finally { srv.close(); }
});

test('"Your games" never gives away a hidden score cut or gift', async () => {
  const pool = createFakePool();
  const drawbacks = { ids: { 1: 1, 2: 2 }, wallyHiddenPoints: 7, hiddenPoints: { 1: 3, 2: 4 }, giftPoints: { 1: 10, 2: 0 } };
  const state = { mode: 'drawbacks', currentPlayer: 1, history: [], scores: { 1: 63, 2: 16 }, drawbacks };
  const clock = { remaining: { 1: 1000, 2: 1000 }, initialMs: 1000, overtimeMs: 0, turnStartedAt: null };
  const friendGame = {
    id: 'f', status: 'active', settings: { mode: 'drawbacks' }, clock, state: { ...state, multiplayer: true },
    seats: { 1: { userId: 'u-sid', name: 'sid' }, 2: { userId: 'u-amy', name: 'amy' } },
  };
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive: createMemoryArchive(), slots: { friendGames: async () => [friendGame], count: async () => 0 } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const headers = (user) => ({ 'Content-Type': 'text/plain', 'X-Test-User': user });
  const scores = async (user) => Object.fromEntries((await (await fetch(`${base}/mine`, { headers: headers(user) })).json()).games.map((g) => [g.kind, [g.yourScore, g.theirScore]]));
  try {
    const made = await fetch(base, { method: 'POST', headers: headers('u-sid'), body: JSON.stringify({ mode: 'classic', opponentId: 'wally' }) });
    const row = pool.rows.get((await made.json()).gameId);
    Object.assign(row.state, { scores: state.scores, drawbacks });
    assert.deepEqual(await scores('u-sid'), { bot: [53, 23], mp: [53, 20] });
    // Amy's side: her own real score, sid's with his cut hidden.
    assert.deepEqual((await scores('u-amy')).mp, [16, 66]);
  } finally { server.close(); }
});
