// The profile's Games tabs (?only= in auth/mount.js, ONLY in
// games/archive.js): each tab's games come straight from the server, the
// same from Postgres (PGlite) as from the in-memory archive.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import crypto from 'crypto';
import { PGlite } from '@electric-sql/pglite';
import { createMemoryArchive, createPgArchive, ensureArchiveSchema } from '../games/archive.js';
import { mountAuth } from '../auth/mount.js';

const ANN = { userId: 'u-ann', name: 'Ann' };
const BOB = { userId: 'u-bob', name: 'Bob' };
const GUEST = { guest: true, name: 'Guest' };
const bot = (id) => ({ botId: id, name: id });
const START = Date.parse('2026-12-01T12:00:00Z');

// [name, mode, seat 1, seat 2, offRecord], oldest first.
const GAMES = [
  ['friend', 'classic', ANN, BOB],
  ['friend, other seat', 'drawbacks', BOB, ANN],
  ['guest', 'bs', ANN, GUEST],
  ['someone else', 'classic', BOB, bot('wally')],
  ...Array.from({ length: 30 }, (_, i) => [`wally ${i}`, 'classic', ANN, bot('wally')]),
  ['wilma', 'drawbacks', ANN, bot('wilma')],
  ['daily', 'daily', ANN, bot('wally')],
  ['friend, off the record', 'classic', ANN, BOB, true],
  ['wally vs himself', 'classic', bot('wally'), bot('wally')],
];
const NAMES = new Map();
const records = GAMES.map(([name, mode, one, two, offRecord = false], i) => {
  const id = crypto.randomUUID();
  NAMES.set(id, name);
  return {
    id, source: one.botId ? 'film' : two.botId ? 'bot' : 'mp', mode, lexicon: 'NWL23', dailyDate: mode === 'daily' ? '2026-12-01' : null,
    seats: { 1: one, 2: two }, settings: null, endedAt: START + i * 60000,
    state: { history: [], offRecord, endReason: 'wentOut', final: { player1Score: 300, player2Score: 400, winner: 'bot' } },
  };
});

async function serve(t, archive) {
  for (const r of records) await archive.save(r);
  const user = { id: 'u-ann', username: 'ann', displayUsername: 'Ann' };
  const auth = {
    api: { getSession: async () => null },
    $context: Promise.resolve({ adapter: { findOne: async ({ model }) => (model === 'user' ? user : null), findMany: async () => [] } }),
    handler: async () => new Response('', { status: 404 }),
  };
  const app = express();
  mountAuth(app, auth, process.env, { archive });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(() => server.close());
  return async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    assert.equal(res.status, 200, path);
    const body = await res.json();
    return { names: body.games.map((g) => NAMES.get(g.id)), next: body.next };
  };
}

async function checkTabs(get) {
  const tab = async (only) => (await get(`/profiles/ann/games?limit=20&only=${only}`));
  assert.deepEqual(await tab('people'), { names: ['guest', 'friend, other seat', 'friend'], next: null });
  assert.deepEqual((await tab('drawbacks')).names, ['wilma', 'friend, other seat']);
  assert.deepEqual((await tab('bs')).names, ['guest']);
  assert.deepEqual((await tab('daily')).names, ['daily']);
  assert.deepEqual((await tab('bots')).names.slice(0, 3), ['daily', 'wilma', 'wally 29']);
  // Paging stays inside the tab.
  const first = await tab('wally');
  assert.equal(first.names.length, 20);
  assert.equal(first.names[1], 'wally 29');
  const rest = await get(`/profiles/ann/games?limit=20&only=wally&before=${first.next}`);
  assert.equal(rest.names.length, 11);
  assert.equal(rest.names.at(-1), 'wally 0');
  // No tab, or one it doesn't know: every game.
  const all = await get('/profiles/ann/games?limit=50');
  assert.equal(all.names.length, 35);
  assert.deepEqual(await get('/profiles/ann/games?limit=50&only=nonsense'), all);
  // A bot's profile, from its side.
  const people = await get('/bots/wally/games?limit=50&only=people');
  assert.equal(people.names.length, 32);
  assert.deepEqual((await get('/bots/wally/games?only=bots')).names, ['wally vs himself']);
}

test('profile tabs: in memory', async (t) => checkTabs(await serve(t, createMemoryArchive())));

test('profile tabs: in Postgres', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const pool = { query: async (sql, args) => {
    const r = args ? await db.query(sql, args) : (await db.exec(sql)).at(-1);
    return { rows: r.rows, rowCount: r.affectedRows };
  } };
  await ensureArchiveSchema(pool);
  await checkTabs(await serve(t, createPgArchive(pool)));
});
