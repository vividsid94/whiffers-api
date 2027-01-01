// Watching live games (games/watch.js). Mostly about what must never leak:
// the players can open the watch page too.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createState } from '../games/engine.js';
import { classicDeal } from '../games/daily.js';
import { createClock } from '../mp/clock.js';
import { createMemoryStore } from '../mp/store.js';
import { createDrawbackState } from '../games/drawbacks.js';
import { createFakePool } from './fakePool.js';
import { insertGame } from '../games/repo.js';
import { boardLine, createWatch, watchView, LIVE_MS } from '../games/watch.js';

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SECRET = 'QJXZV?K'; // the rack that must not be seen

const users = ['sid', 'maya', 'rob'].map((n) => ({ id: `u-${n}`, name: n, username: n, displayUsername: n }));

function setup() {
  const social = {}; // userId -> settings
  const auth = {
    api: { getSession: async ({ headers }) => { const user = users.find((u) => u.id === headers.get('x-test-user')); return user ? { user } : null; } },
    $context: Promise.resolve({ adapter: { findOne: async ({ model, where }) => {
      const id = where[0].value;
      if (model === 'user') return users.find((u) => u.id === id) ?? null;
      return social[id] ? { data: { v: 1, social: social[id] } } : null;
    } } }),
  };
  let t = Date.now();
  const pool = createFakePool();
  const mpStore = createMemoryStore();
  const told = [];
  const watch = createWatch({ pool, mpStore, auth, now: () => t, rateLimits: false, notify: (userId, msg) => told.push({ userId, ...msg }) });
  return { social, pool, mpStore, told, watch, now: () => t, advance: (ms) => { t += ms; } };
}

async function serve(ctx) {
  const app = express();
  app.use('/watch', ctx.watch.router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  return {
    get: async (path, user) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/watch${path}`, { headers: user ? { 'X-Test-User': user } : {} });
      return { status: res.status, body: await res.json() };
    },
    close: () => { ctx.watch.close(); server.close(); },
  };
}

const stateFor = (mode, extra = {}) => ({ ...createState({ mode, lexicon: 'NWL23', opponentId: 'wally', ...classicDeal(), firstPlayer: 1 }), ...extra });

async function addBot(ctx, n, { mode = 'classic', userId = 'u-sid', state = {} } = {}) {
  const s = stateFor(mode, { clock: createClock({ minutes: 20, overtimeMinutes: 1 }, ctx.now()), ...state });
  s.racks = { 1: ['C', 'A', 'T'], 2: [...SECRET] };
  await insertGame(ctx.pool, { id: ID(n), tokenHash: 'x', mode, lexicon: 'NWL23', opponentId: 'wally', dailyDate: null, state: s, userId, userName: userId ? userId.slice(2) : null });
}

function mpGame(ctx, n, { mode = 'classic', seat2 = { userId: 'u-maya', name: 'maya', guest: false }, state = {} } = {}) {
  const s = stateFor(mode, { multiplayer: true, ...state });
  s.racks = { 1: [...SECRET], 2: [...SECRET] };
  return {
    id: ID(n), code: null, status: 'active', version: 3, settings: { mode, lexicon: 'NWL23' },
    seats: { 1: { userId: 'u-sid', name: 'sid', guest: false }, 2: seat2 },
    state: s, clock: createClock({ minutes: 10, overtimeMinutes: 1 }, ctx.now()), createdAt: ctx.now(), updatedAt: ctx.now(),
  };
}

test('a bot game: the player\'s rack shows, the bot\'s never does', async () => {
  const ctx = setup();
  await addBot(ctx, 1);
  const srv = await serve(ctx);
  try {
    const { games } = (await srv.get('')).body;
    assert.equal(games.length, 1);
    assert.deepEqual([games[0].players[1].name, games[0].players[2].botId], ['sid', 'wally']);
    const { game } = (await srv.get(`/${ID(1)}`)).body;
    assert.deepEqual(game.racks, { 1: ['C', 'A', 'T'], 2: null });
    assert.ok(!('bag' in game));
    assert.equal(game.clock.running, 1);
    assert.equal(game.clock[2], 20 * 60 * 1000);
  } finally { srv.close(); }
});

test('the list: a compact board, the last play and clocks, but no racks', async () => {
  const ctx = setup();
  await addBot(ctx, 1);
  const srv = await serve(ctx);
  try {
    const [g] = (await srv.get('')).body.games;
    assert.equal(g.board, Array(15).fill('.'.repeat(15)).join('/'));
    assert.deepEqual(g.last, []);
    assert.equal(g.clock.running, 1);
    for (const k of ['racks', 'unseen', 'history', 'drawbacks']) assert.ok(!(k in g), k);
  } finally { srv.close(); }
  const board = [[0, 'C', 'A'], [4, 0, 'T']];
  const history = [{ placed: [{ row: 0, col: 1 }, { row: 0, col: 2 }] }, { placed: [] }];
  assert.deepEqual(boardLine({ board, blankTiles: [{ row: 1, col: 2 }], history }), { board: '.CA/..t', last: [[0, 1], [0, 2]] });
});

test('two people: both drawbacks, but no racks, exchanged letters, hidden cuts or gifts until it ends', () => {
  const ctx = setup();
  const history = [
    { player: 1, type: 'play', placed: [], words: ['CAT'], score: 5, fullScore: 20, hiddenAfter: 15, total: 5, rack: [...SECRET], drawbackNote: 'x' },
    { player: 2, type: 'play', placed: [], words: ['DOG'], score: 30, giftBonus: 10, giftAfter: 10, total: 30, rack: [...SECRET] },
    { player: 1, type: 'exchange', placed: [], words: [], score: 0, total: 5, exchanged: ['Q', 'J'], rack: [...SECRET] },
  ];
  const drawbacks = { ...createDrawbackState(), hiddenPoints: { 1: 15, 2: 0 }, giftPoints: { 1: 0, 2: 10 } };
  const g = mpGame(ctx, 1, { mode: 'drawbacks', state: { history, drawbacks, scores: { 1: 5, 2: 30 } } });
  const wrapped = (state) => ({ ...g, kind: 'mp', mode: 'drawbacks', lexicon: 'NWL23', state, players: {} });
  const view = watchView(wrapped(g.state), ctx.now());
  assert.deepEqual(view.racks, { 1: null, 2: null });
  assert.deepEqual(view.drawbacks, { 1: drawbacks.ids[1], 2: drawbacks.ids[2] });
  assert.deepEqual(view.scores, { 1: 20, 2: 20 });
  assert.deepEqual(view.history.map((h) => [h.score, h.total]), [[20, 20], [20, 20], [0, 20]]);
  assert.equal(view.history[2].exchangedCount, 2);
  const keys = new Set(view.history.flatMap(Object.keys));
  for (const k of ['rack', 'exchanged', 'fullScore', 'hiddenAfter', 'giftBonus', 'giftAfter', 'drawbackNote']) assert.ok(!keys.has(k), k);

  const over = watchView(wrapped({ ...g.state, ended: true, endReason: 'normal', final: { player1Score: 5, player2Score: 30, winner: 'bot' } }), ctx.now());
  assert.deepEqual(over.scores, { 1: 5, 2: 30 });
  assert.equal(over.winner, 2);
  assert.equal(over.drawbacks[1], drawbacks.ids[1]);
});

test('a bot\'s drawback shows, never its rack, a BS claim never says whether it\'s a bluff', async () => {
  const ctx = setup();
  const drawbacks = createDrawbackState();
  await addBot(ctx, 1, { mode: 'drawbacks', state: { drawbacks } });
  const srv = await serve(ctx);
  try {
    const { game } = (await srv.get(`/${ID(1)}`)).body;
    assert.equal(game.drawbacks[1], drawbacks.ids[1]);
    assert.equal(game.drawbacks[2], drawbacks.ids[2]);
    assert.equal(game.racks[2], null);
  } finally { srv.close(); }
  const pending = { player: 1, tiles: [{ row: 7, col: 7, letter: 'Q' }], claim: 50, realScore: 12, invalidWords: ['QQ'], bluff: true };
  const g = mpGame(ctx, 2, { mode: 'bs', state: { bs: { pending, last: null } } });
  const text = JSON.stringify(watchView({ ...g, kind: 'mp', mode: 'bs', players: {} }, ctx.now()));
  assert.match(text, /"claim":\{"player":1,"points":50\}/);
  assert.doesNotMatch(text, /bluff|realScore|invalidWords/);
});

test('never listed or opened: the Daily, guests\' bot games, quiet games', async () => {
  const ctx = setup();
  await addBot(ctx, 1, { mode: 'daily' });
  await addBot(ctx, 2, { userId: null });
  await addBot(ctx, 3);
  ctx.pool.rows.get(ID(3)).updated_at = ctx.now() - LIVE_MS - 1000;
  const srv = await serve(ctx);
  try {
    assert.deepEqual((await srv.get('')).body.games, []);
    assert.equal((await srv.get(`/${ID(1)}`)).status, 404);
    assert.equal((await srv.get(`/${ID(2)}`)).status, 404);
    assert.equal((await srv.get('/nonsense')).status, 404);
  } finally { srv.close(); }
});

test('turning it off, hiding and blocking; a friend game needs both players', async () => {
  const ctx = setup();
  await addBot(ctx, 1);
  await ctx.mpStore.insert(mpGame(ctx, 2));
  await ctx.mpStore.insert(mpGame(ctx, 3, { seat2: { userId: null, name: 'Real Name', guest: true } }));
  const srv = await serve(ctx);
  const ids = async (user) => (await srv.get('', user)).body.games.map((g) => g.gameId).sort();
  const settle = () => ctx.advance(20_000); // past the caches
  try {
    assert.deepEqual(await ids(), [ID(1), ID(2), ID(3)]);
    assert.doesNotMatch(JSON.stringify((await srv.get('')).body), /Real Name/);
    ctx.social['u-maya'] = { allowWatching: false }; settle();
    assert.deepEqual(await ids(), [ID(1), ID(3)]);
    assert.equal((await srv.get(`/${ID(2)}`)).status, 404);
    ctx.social['u-maya'] = { showOnline: false }; settle();
    assert.deepEqual(await ids(), [ID(1), ID(3)]);
    ctx.social['u-maya'] = {};
    ctx.social['u-sid'] = { blocked: ['u-rob'] }; settle();
    assert.deepEqual(await ids('u-rob'), []);
    assert.equal((await srv.get(`/${ID(1)}`, 'u-rob')).status, 404);
    assert.equal((await ids('u-maya')).length, 3);
  } finally { srv.close(); }
});

test('watchers are counted, the players are told, and watching yourself doesn\'t count', async () => {
  const ctx = setup();
  await addBot(ctx, 1);
  const srv = await serve(ctx);
  try {
    assert.equal((await srv.get(`/${ID(1)}?w=tab-aaaaaa`)).body.watchers, 1);
    assert.equal((await srv.get(`/${ID(1)}?w=tab-aaaaaa`)).body.watchers, 1);
    assert.equal((await srv.get(`/${ID(1)}?w=tab-bbbbbb`, 'u-rob')).body.watchers, 2);
    assert.equal((await srv.get(`/${ID(1)}?w=tab-cccccc`, 'u-sid')).body.watchers, 2);
    assert.deepEqual(ctx.told.map((m) => [m.userId, m.count]), [['u-sid', 1], ['u-sid', 2]]);
    assert.deepEqual((await srv.get(`/${ID(1)}?v=0`)).body, { unchanged: true, watchers: 2 });
    ctx.advance(11_000);
    ctx.watch.dropGone();
    assert.equal(ctx.told.at(-1).count, 0);
  } finally { srv.close(); }
});
