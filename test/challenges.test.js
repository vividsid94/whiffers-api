// Direct challenges (mp/challenges.js): signed-in players who've played each
// other see who's online and challenge them; the other side accepts or not.
// Sign-in is faked with an X-Test-User header (also on the socket).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import WebSocket from 'ws';

process.env.DAILY_SECRET = 'test-secret-0123456789abcdef';
const { createMemoryArchive } = await import('../games/archive.js');
const { createMultiplayer } = await import('../mp/routes.js');
const { createMemoryStore } = await import('../mp/store.js');
const { SOCKET_PATH } = await import('../mp/hub.js');

const USERS = {
  'u-alice': { id: 'u-alice', name: 'Alice A', username: 'alice', displayUsername: 'Alice' },
  'u-bob': { id: 'u-bob', name: 'Bob B', username: 'bob', displayUsername: 'Bob' },
  'u-carol': { id: 'u-carol', name: 'Carol C', username: 'carol', displayUsername: 'Carol' },
};

function fakeAuth() {
  const userData = new Map();
  const adapter = {
    async findOne({ model, where }) {
      const { field, value } = where[0];
      if (model === 'user') return Object.values(USERS).find((u) => u[field] === value) ?? null;
      if (model === 'userData') return userData.get(value) ?? null;
      return null;
    },
    async create({ model, data }) { if (model === 'userData') userData.set(data.userId, data); return data; },
    async update({ model, where, update }) { if (model === 'userData') userData.set(where[0].value, { ...userData.get(where[0].value), ...update }); },
  };
  return {
    api: { getSession: async ({ headers }) => { const u = USERS[headers.get('x-test-user')]; return u ? { user: u } : null; } },
    $context: Promise.resolve({ adapter }),
  };
}

async function startServer() {
  const archive = createMemoryArchive();
  const auth = fakeAuth();
  const app = express();
  const mp = createMultiplayer({ store: createMemoryStore(), auth, isAllowedOrigin: () => true, archive, rateLimits: false });
  app.use('/mp', mp.router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  mp.attachSockets(server);
  const port = server.address().port;
  const sockets = [];
  return {
    base: `http://127.0.0.1:${port}`,
    // A signed-in player's open tab: collects every message it's sent.
    async lobby(user, { busy = false } = {}) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${SOCKET_PATH}`, { headers: { 'X-Test-User': user, Origin: 'http://localhost' } });
      sockets.push(ws);
      const messages = [];
      ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'lobby', busy }));
      await until(() => messages.some((m) => m.type === 'lobby'));
      return { ws, messages, busy: (b) => ws.send(JSON.stringify({ type: 'busy', busy: b })) };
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

async function call(base, method, path, { user, seatToken, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Test-User': user } : {}), ...(seatToken ? { 'X-Seat-Token': seatToken } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const SETTINGS = { mode: 'classic', minutes: 10, overtimeMinutes: 1 };

// Alice and Bob finish a game together (Bob resigns), so they can challenge
// each other. Carol has never played either.
async function playedBefore(srv) {
  const inv = await call(srv.base, 'POST', '/mp/invites', { user: 'u-alice', body: { settings: SETTINGS } });
  const join = await call(srv.base, 'POST', `/mp/invites/${inv.body.code}/join`, { user: 'u-bob', body: {} });
  await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/resign`, { seatToken: join.body.token });
  await new Promise((r) => setTimeout(r, 30));
}

test('people you have played: online, busy, offline, and who can be challenged', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    let people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.deepEqual(people.map((p) => [p.username, p.status, p.canChallenge, p.wins, p.losses]), [['bob', 'offline', false, 1, 0]]);

    const bob = await srv.lobby('u-bob');
    people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.equal(people[0].status, 'online');
    assert.equal(people[0].canChallenge, true);

    bob.busy(true);
    await new Promise((r) => setTimeout(r, 30));
    people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.equal(people[0].status, 'busy');
    assert.equal(people[0].canChallenge, false);

    // Signed out: no list.
    assert.equal((await call(srv.base, 'GET', '/mp/people')).status, 401);
    // Carol has played nobody.
    assert.deepEqual((await call(srv.base, 'GET', '/mp/people', { user: 'u-carol' })).body.people, []);
  } finally { srv.close(); }
});

test('a challenge accepted starts a game for both, with no link', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    const alice = await srv.lobby('u-alice');
    const bob = await srv.lobby('u-bob');

    // Only people you've played.
    await srv.lobby('u-carol');
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'carol', settings: SETTINGS } })).status, 403);

    const sent = await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'Bob', settings: SETTINGS } });
    assert.equal(sent.status, 201);
    await until(() => bob.messages.some((m) => m.type === 'challenge'));
    const popup = bob.messages.find((m) => m.type === 'challenge').challenge;
    assert.equal(popup.from.name, 'Alice');
    assert.equal(popup.settings.minutes, 10);

    // One at a time.
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } })).body.error, 'already_challenging');
    // After a reload, Bob can find it again.
    assert.equal((await call(srv.base, 'GET', '/mp/challenges', { user: 'u-bob' })).body.incoming[0].id, popup.id);
    // Only Bob can accept it.
    assert.equal((await call(srv.base, 'POST', `/mp/challenges/${popup.id}/accept`, { user: 'u-carol' })).status, 404);

    const accepted = await call(srv.base, 'POST', `/mp/challenges/${popup.id}/accept`, { user: 'u-bob' });
    assert.equal(accepted.status, 200);
    await until(() => alice.messages.some((m) => m.type === 'challenge-accepted'));
    assert.equal(alice.messages.find((m) => m.type === 'challenge-accepted').gameId, accepted.body.gameId);

    // Both open it with their sign-in alone.
    const a = await call(srv.base, 'GET', `/mp/games/${accepted.body.gameId}`, { user: 'u-alice' });
    const b = await call(srv.base, 'GET', `/mp/games/${accepted.body.gameId}`, { user: 'u-bob' });
    assert.equal(a.body.game.status, 'active');
    assert.equal(a.body.game.opponent.name, 'Bob');
    assert.equal(b.body.game.opponent.name, 'Alice');
    assert.equal(a.body.game.settings.minutes, 10);
  } finally { srv.close(); }
});

test('"Not now" tells the challenger only that they are unavailable, and asking again waits', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    const alice = await srv.lobby('u-alice');
    await srv.lobby('u-bob');
    const { body } = await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } });
    await call(srv.base, 'POST', `/mp/challenges/${body.challenge.id}/decline`, { user: 'u-bob' });
    await until(() => alice.messages.some((m) => m.type === 'challenge-ended'));
    assert.equal(alice.messages.find((m) => m.type === 'challenge-ended').reason, 'unavailable');
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } })).status, 429);
    // ...and the list doesn't offer Challenge meanwhile.
    assert.equal((await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people[0].canChallenge, false);
  } finally { srv.close(); }
});

test('the challenger can cancel; the popup goes away', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    await srv.lobby('u-alice');
    const bob = await srv.lobby('u-bob');
    const { body } = await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } });
    assert.equal((await call(srv.base, 'POST', `/mp/challenges/${body.challenge.id}/cancel`, { user: 'u-alice' })).status, 200);
    await until(() => bob.messages.some((m) => m.type === 'challenge-cancelled'));
    assert.equal((await call(srv.base, 'POST', `/mp/challenges/${body.challenge.id}/accept`, { user: 'u-bob' })).status, 404);
  } finally { srv.close(); }
});

test('hiding, turning challenges off, and blocking all look like "unavailable"', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    await srv.lobby('u-bob');
    const challenge = () => call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } });
    const bobSees = () => call(srv.base, 'GET', '/mp/people', { user: 'u-alice' }).then((r) => r.body.people[0]);

    // Hidden: shown offline, can't be challenged.
    assert.deepEqual((await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { showOnline: false } })).body, { showOnline: false, allowChallenges: true, blocked: [] });
    assert.equal((await bobSees()).status, 'offline');
    assert.equal((await challenge()).body.error, 'unavailable');

    // Visible again but challenges off.
    await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { showOnline: true, allowChallenges: false } });
    assert.equal((await bobSees()).status, 'online');
    assert.equal((await bobSees()).canChallenge, false);
    assert.equal((await challenge()).body.error, 'unavailable');

    // Challenges on, but Alice blocked.
    await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { allowChallenges: true } });
    const blocked = await call(srv.base, 'POST', '/mp/social/block', { user: 'u-bob', body: { username: 'alice', blocked: true } });
    assert.deepEqual(blocked.body.blocked, ['Alice']);
    assert.equal((await bobSees()).canChallenge, false);
    assert.equal((await challenge()).body.error, 'unavailable');

    // Unblocked: works.
    await call(srv.base, 'POST', '/mp/social/block', { user: 'u-bob', body: { username: 'alice', blocked: false } });
    assert.equal((await challenge()).status, 201);
  } finally { srv.close(); }
});

test('a device syncing saved progress cannot change the social settings', async () => {
  const { mergeData } = await import('../auth/userData.js');
  const stored = { v: 1, social: { showOnline: false, allowChallenges: true, blocked: ['u-x'] } };
  const merged = mergeData(stored, { settings: { theme: 'dark' }, social: { showOnline: true, blocked: [] } });
  assert.deepEqual(merged.social, stored.social);
  assert.equal(merged.settings.theme, 'dark');
});
