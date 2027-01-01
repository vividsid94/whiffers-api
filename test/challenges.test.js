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
const { createSlots } = await import('../games/slots.js');

const USERS = {
  'u-alice': { id: 'u-alice', name: 'Alice A', username: 'alice', displayUsername: 'Alice' },
  'u-bob': { id: 'u-bob', name: 'Bob B', username: 'bob', displayUsername: 'Bob' },
  'u-carol': { id: 'u-carol', name: 'Carol C', username: 'carol', displayUsername: 'Carol' },
};

function fakeAuth() {
  const userData = new Map();
  let friendships = [];
  const matches = (row, where) => where.every(({ field, value }) => row[field] === value);
  const adapter = {
    async findOne({ model, where }) {
      const { field, value } = where[0];
      if (model === 'user') return Object.values(USERS).find((u) => u[field] === value) ?? null;
      if (model === 'userData') return userData.get(value) ?? null;
      if (model === 'friendship') return friendships.find((r) => matches(r, where)) ?? null;
      return null;
    },
    async findMany({ model, where }) { return model === 'friendship' ? friendships.filter((r) => matches(r, where)) : []; },
    async create({ model, data }) {
      if (model === 'userData') userData.set(data.userId, data);
      if (model === 'friendship') friendships.push({ ...data });
      return data;
    },
    async update({ model, where, update }) {
      if (model === 'userData') userData.set(where[0].value, { ...userData.get(where[0].value), ...update });
      if (model === 'friendship') friendships = friendships.map((r) => (matches(r, where) ? { ...r, ...update } : r));
    },
    async delete({ model, where }) { if (model === 'friendship') friendships = friendships.filter((r) => !matches(r, where)); },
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
  const store = createMemoryStore();
  const slots = createSlots({ mpStore: store }); // friend games only here
  const mp = createMultiplayer({ store, auth, isAllowedOrigin: () => true, archive, rateLimits: false, slots });
  app.use('/mp', mp.router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  mp.attachSockets(server);
  const port = server.address().port;
  const sockets = [];
  return {
    base: `http://127.0.0.1:${port}`,
    store,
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

test('people you have played: online, offline, and who can be challenged', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    let people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.deepEqual(people.map((p) => [p.username, p.status, p.canChallenge, p.wins, p.losses]), [['bob', 'offline', false, 1, 0]]);
    // Their look's avatar comes along (the default: their initial).
    assert.equal(people[0].avatar, 'initial');

    const bob = await srv.lobby('u-bob');
    people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.equal(people[0].status, 'online');
    assert.equal(people[0].canChallenge, true);

    // In a game (an old tab saying "busy") is still just online.
    bob.busy(true);
    await new Promise((r) => setTimeout(r, 30));
    people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.equal(people[0].status, 'online');
    assert.equal(people[0].canChallenge, true);

    // With 3 games going (open invites count), they can't be challenged.
    for (let i = 0; i < 3; i++) assert.equal((await call(srv.base, 'POST', '/mp/invites', { user: 'u-bob', body: { settings: SETTINGS } })).status, 201);
    people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.equal(people[0].status, 'online');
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
    assert.deepEqual((await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { showOnline: false } })).body, { showOnline: false, allowChallenges: true, challengesFrom: 'all', requestsFrom: 'anyone', allowWatching: true, blocked: [] });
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
  const stored = { v: 1, social: { showOnline: false, allowChallenges: true, challengesFrom: 'all', requestsFrom: 'anyone', allowWatching: true, blocked: ['u-x'] } };
  const merged = mergeData(stored, { settings: { theme: 'dark' }, social: { showOnline: true, blocked: [] } });
  assert.deepEqual(merged.social, stored.social);
  assert.equal(merged.settings.theme, 'dark');
});

// --- Friends ------------------------------------------------------------------

const friends = (srv, user) => call(srv.base, 'GET', '/mp/friends', { user }).then((r) => r.body);
const ask = (srv, user, username) => call(srv.base, 'POST', '/mp/friends/request', { user, body: { username } });

test('a friend request, accepted, makes two strangers friends who can challenge each other', async () => {
  const srv = await startServer();
  try {
    const carol = await srv.lobby('u-carol');
    // Alice and Carol have never played: no challenge yet.
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'carol', settings: SETTINGS } })).status, 403);

    assert.equal((await ask(srv, 'u-alice', 'Carol')).body.relation, 'sent');
    await until(() => carol.messages.some((m) => m.type === 'friends-changed'));
    assert.deepEqual((await friends(srv, 'u-alice')).outgoing.map((f) => f.name), ['Carol']);
    assert.deepEqual((await friends(srv, 'u-carol')).incoming.map((f) => [f.name, f.played]), [['Alice', false]]);
    assert.equal((await call(srv.base, 'GET', '/mp/friends/alice', { user: 'u-carol' })).body.relation, 'received');
    // Asking twice is harmless.
    assert.equal((await ask(srv, 'u-alice', 'carol')).body.relation, 'sent');

    const alice = await srv.lobby('u-alice');
    assert.equal((await call(srv.base, 'POST', '/mp/friends/accept', { user: 'u-carol', body: { username: 'alice' } })).body.relation, 'friends');
    await until(() => alice.messages.some((m) => m.type === 'friends-changed'));
    assert.deepEqual((await friends(srv, 'u-alice')).friends.map((f) => f.name), ['Carol']);

    // Friends show in the people list (never played) and can be challenged.
    const people = (await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people;
    assert.deepEqual(people.map((p) => [p.name, p.friend, p.games, p.status, p.canChallenge]), [['Carol', true, 0, 'online', true]]);
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'carol', settings: SETTINGS } })).status, 201);
  } finally { srv.close(); }
});

test('asking someone who already asked you makes you friends', async () => {
  const srv = await startServer();
  try {
    await ask(srv, 'u-alice', 'bob');
    assert.equal((await ask(srv, 'u-bob', 'alice')).body.relation, 'friends');
    assert.equal((await friends(srv, 'u-alice')).friends.length, 1);
  } finally { srv.close(); }
});

test('declining, cancelling and unfriending are silent; blocking ends a friendship', async () => {
  const srv = await startServer();
  try {
    // Declined: Alice still sees "sent", Carol sees nothing.
    await ask(srv, 'u-alice', 'carol');
    await call(srv.base, 'POST', '/mp/friends/remove', { user: 'u-carol', body: { username: 'alice' } });
    assert.equal((await friends(srv, 'u-carol')).incoming.length, 0);
    assert.deepEqual((await friends(srv, 'u-alice')).outgoing.map((f) => f.name), ['Carol']);
    assert.equal((await call(srv.base, 'GET', '/mp/friends/carol', { user: 'u-alice' })).body.relation, 'sent');
    assert.equal((await ask(srv, 'u-alice', 'carol')).body.relation, 'sent');
    assert.equal((await friends(srv, 'u-carol')).incoming.length, 0);
    // If Carol changes her mind and asks Alice, they're friends.
    assert.equal((await ask(srv, 'u-carol', 'alice')).body.relation, 'friends');
    await call(srv.base, 'POST', '/mp/friends/remove', { user: 'u-carol', body: { username: 'alice' } });
    assert.equal((await friends(srv, 'u-alice')).friends.length, 0);
    // Asked again, then cancelled by Alice.
    await ask(srv, 'u-alice', 'carol');
    await call(srv.base, 'POST', '/mp/friends/remove', { user: 'u-alice', body: { username: 'carol' } });
    assert.equal((await friends(srv, 'u-carol')).incoming.length, 0);

    // Friends, then Carol blocks Alice: not friends any more.
    await ask(srv, 'u-alice', 'carol');
    await call(srv.base, 'POST', '/mp/friends/accept', { user: 'u-carol', body: { username: 'alice' } });
    await call(srv.base, 'POST', '/mp/social/block', { user: 'u-carol', body: { username: 'alice', blocked: true } });
    assert.equal((await friends(srv, 'u-alice')).friends.length, 0);
    // A blocked player's new request looks sent but never arrives.
    assert.equal((await ask(srv, 'u-alice', 'carol')).body.relation, 'sent');
    assert.equal((await friends(srv, 'u-carol')).incoming.length, 0);
    assert.equal((await call(srv.base, 'GET', '/mp/friends/alice', { user: 'u-carol' })).body.relation, 'none');
  } finally { srv.close(); }
});

test('"requests from" and "challenges from" settings', async () => {
  const srv = await startServer();
  try {
    // Carol takes requests only from people she's played: Alice's never arrives.
    await call(srv.base, 'POST', '/mp/social', { user: 'u-carol', body: { requestsFrom: 'played' } });
    await ask(srv, 'u-alice', 'carol');
    assert.equal((await friends(srv, 'u-carol')).incoming.length, 0);

    // Bob (played with Alice) takes challenges from friends only.
    await playedBefore(srv);
    await srv.lobby('u-bob');
    const social = await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { challengesFrom: 'friends' } });
    assert.equal(social.body.challengesFrom, 'friends');
    assert.equal(social.body.allowChallenges, true);
    assert.equal((await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people[0].canChallenge, false);
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } })).body.error, 'unavailable');
    // ...until they're friends.
    await ask(srv, 'u-alice', 'bob');
    await call(srv.base, 'POST', '/mp/friends/accept', { user: 'u-bob', body: { username: 'alice' } });
    assert.equal((await call(srv.base, 'GET', '/mp/people', { user: 'u-alice' })).body.people[0].canChallenge, true);

    // The old on/off switch still maps onto it.
    assert.equal((await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { allowChallenges: false } })).body.challengesFrom, 'nobody');
  } finally { srv.close(); }
});

test('friend requests: unknown players, yourself, and the pending limit', async () => {
  const { requestFriend, MAX_PENDING_OUT, REQUEST_TTL_MS, friendshipsFor } = await import('../auth/friends.js');
  const srv = await startServer();
  try {
    assert.equal((await ask(srv, 'u-alice', 'nobody_here')).status, 404);
    assert.equal((await ask(srv, 'u-alice', 'alice')).status, 404);
    assert.equal((await call(srv.base, 'GET', '/mp/friends', {})).status, 401);
  } finally { srv.close(); }

  // Straight against the store: the cap, and lapsed requests.
  const auth = fakeAuth();
  for (let i = 0; i < MAX_PENDING_OUT; i++) await requestFriend(auth, 'u-me', `u-${i}`, 1000);
  await assert.rejects(requestFriend(auth, 'u-me', 'u-one-more', 1000), /too_many_requests/);
  // Thirty days on, they've all lapsed.
  assert.equal((await friendshipsFor(auth, 'u-me', 1000 + REQUEST_TTL_MS + 1)).length, 0);
  assert.equal(await requestFriend(auth, 'u-me', 'u-one-more', 1000 + REQUEST_TTL_MS + 1), 'sent');
});

// Friend games share the 3-game cap with bot games (games/slots.js); an open
// invite holds a slot. Guests have no cap.
test('3 games at most: invites, joins, challenges and rematches all count', async () => {
  const srv = await startServer();
  const invite = (user) => call(srv.base, 'POST', '/mp/invites', { user, body: { settings: SETTINGS } });
  try {
    await playedBefore(srv); // ended: holds no slot
    await srv.lobby('u-alice');
    await srv.lobby('u-bob');

    // Alice: one game with Carol, two open invites = 3.
    const withCarol = await invite('u-alice');
    assert.equal((await call(srv.base, 'POST', `/mp/invites/${withCarol.body.code}/join`, { user: 'u-carol', body: {} })).status, 200);
    await invite('u-alice');
    await invite('u-alice');
    const fourth = await invite('u-alice');
    assert.equal(fourth.status, 409);
    assert.equal(fourth.body.error, 'too_many_games');

    // She can't join Bob's invite, or challenge him, or be challenged.
    const bobs = await invite('u-bob');
    const join = await call(srv.base, 'POST', `/mp/invites/${bobs.body.code}/join`, { user: 'u-alice', body: {} });
    assert.equal(join.body.error, 'too_many_games');
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-alice', body: { username: 'bob', settings: SETTINGS } })).body.error, 'too_many_games');
    assert.equal((await call(srv.base, 'POST', '/mp/challenges', { user: 'u-bob', body: { username: 'alice', settings: SETTINGS } })).body.error, 'unavailable');

    // A guest is never capped.
    const guestJoin = await call(srv.base, 'POST', `/mp/invites/${bobs.body.code}/join`, { body: { guestName: 'Gus' } });
    assert.equal(guestJoin.status, 200);

    // Bob challenges Alice while she has room; she fills up before accepting.
    const games = await srv.store.listForUser('u-alice');
    const anInvite = games.find((g) => g.status === 'waiting');
    assert.equal((await call(srv.base, 'POST', `/mp/games/${anInvite.id}/cancel`, { user: 'u-alice' })).status, 200);
    const ch = await call(srv.base, 'POST', '/mp/challenges', { user: 'u-bob', body: { username: 'alice', settings: SETTINGS } });
    assert.equal(ch.status, 201);
    await invite('u-alice'); // full again
    const accept = await call(srv.base, 'POST', `/mp/challenges/${ch.body.challenge.id}/accept`, { user: 'u-alice' });
    assert.equal(accept.body.error, 'too_many_games');
  } finally { srv.close(); }
});

test('a rematch needs a free slot on both sides', async () => {
  const srv = await startServer();
  const invite = (user) => call(srv.base, 'POST', '/mp/invites', { user, body: { settings: SETTINGS } });
  try {
    const inv = await invite('u-alice');
    const join = await call(srv.base, 'POST', `/mp/invites/${inv.body.code}/join`, { user: 'u-bob', body: {} });
    await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/resign`, { seatToken: join.body.token });
    // Alice asks; then Bob fills his 3 slots; his yes is refused.
    assert.equal((await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/rematch`, { seatToken: inv.body.token })).status, 200);
    for (let i = 0; i < 3; i++) await invite('u-bob');
    assert.equal((await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/rematch`, { seatToken: join.body.token })).body.error, 'too_many_games');
    // Alice fills up instead: Bob (with room again) is told she's full.
    for (const g of await srv.store.listForUser('u-bob')) await call(srv.base, 'POST', `/mp/games/${g.id}/cancel`, { user: 'u-bob' });
    for (let i = 0; i < 3; i++) await invite('u-alice');
    assert.equal((await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/rematch`, { seatToken: join.body.token })).body.error, 'opponent_full');
  } finally { srv.close(); }
});

test('a rematch asked for after the other player left the game arrives as a popup', async () => {
  const srv = await startServer();
  try {
    const inv = await call(srv.base, 'POST', '/mp/invites', { user: 'u-alice', body: { settings: SETTINGS } });
    const join = await call(srv.base, 'POST', `/mp/invites/${inv.body.code}/join`, { user: 'u-bob', body: {} });
    await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/resign`, { seatToken: join.body.token });
    // Bob closed the game-over card (he's in the Viewer): on the lobby, not
    // watching the game.
    const alice = await srv.lobby('u-alice');
    const bob = await srv.lobby('u-bob');
    assert.equal((await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/rematch`, { user: 'u-alice' })).status, 200);
    await until(() => bob.messages.some((m) => m.type === 'challenge'));
    const popup = bob.messages.find((m) => m.type === 'challenge').challenge;
    assert.equal(popup.rematch, true);
    assert.equal(popup.from.name, 'Alice');
    // It doesn't stop Alice challenging someone else.
    assert.equal((await call(srv.base, 'GET', '/mp/challenges', { user: 'u-alice' })).body.outgoing, null);

    // Bob says yes: the rematch starts, and Alice (also off the game screen)
    // is sent into it.
    const accepted = await call(srv.base, 'POST', `/mp/challenges/${popup.id}/accept`, { user: 'u-bob' });
    assert.equal(accepted.status, 200);
    assert.ok(accepted.body.gameId);
    await until(() => alice.messages.some((m) => m.type === 'rematch-started'));
    assert.equal(alice.messages.find((m) => m.type === 'rematch-started').gameId, accepted.body.gameId);
    const game = await call(srv.base, 'GET', `/mp/games/${accepted.body.gameId}`, { user: 'u-bob' });
    assert.equal(game.body.game.status, 'active');
  } finally { srv.close(); }
});

test('no rematch popup for someone who turned challenges off', async () => {
  const srv = await startServer();
  try {
    const inv = await call(srv.base, 'POST', '/mp/invites', { user: 'u-alice', body: { settings: SETTINGS } });
    const join = await call(srv.base, 'POST', `/mp/invites/${inv.body.code}/join`, { user: 'u-bob', body: {} });
    await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/resign`, { seatToken: join.body.token });
    await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { allowChallenges: false } });
    const bob = await srv.lobby('u-bob');
    await call(srv.base, 'POST', `/mp/games/${inv.body.gameId}/rematch`, { user: 'u-alice' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bob.messages.some((m) => m.type === 'challenge'), false);
  } finally { srv.close(); }
});

test('people lists update live: coming online, leaving, hiding', async () => {
  const srv = await startServer();
  try {
    await playedBefore(srv);
    const alice = await srv.lobby('u-alice');
    const peopleNotes = () => alice.messages.filter((m) => m.type === 'people').length;

    // Bob opens a tab: Alice is told to refresh her list.
    const bob = await srv.lobby('u-bob');
    await until(() => peopleNotes() === 1);
    // A second tab of his changes nothing she can see.
    const bob2 = await srv.lobby('u-bob');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(peopleNotes(), 1);
    // Closing one tab: still online. Closing the last: offline, she's told.
    bob2.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(peopleNotes(), 1);
    bob.ws.close();
    await until(() => peopleNotes() === 2);

    // Carol has never played or befriended Bob: she hears nothing.
    const carol = await srv.lobby('u-carol');
    const bob3 = await srv.lobby('u-bob');
    await until(() => peopleNotes() === 3);
    assert.equal(carol.messages.filter((m) => m.type === 'people').length, 0);

    // Bob hides himself while online: Alice is told (he now looks offline).
    await call(srv.base, 'POST', '/mp/social', { user: 'u-bob', body: { showOnline: false } });
    await until(() => peopleNotes() === 4);
    // Hidden, his coming and going tells nobody anything.
    bob3.ws.close();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(peopleNotes(), 4);
  } finally {
    srv.close();
  }
});
