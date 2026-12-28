// The dailies' leaderboards (mini/leaderboard.js), over HTTP on PGlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { createMiniRouter } from '../mini/routes.js';
import { ensureMiniSchema } from '../mini/repo.js';
import { weekOf } from '../mini/leaderboard.js';
import { createPgArchive, ensureArchiveSchema, saveFinished } from '../games/archive.js';

const db = new PGlite();
await ensureMiniSchema(db);
await ensureArchiveSchema({ query: (sql) => db.exec(sql) });
const archive = createPgArchive({ query: async (...a) => { const r = await db.query(...a); return { ...r, rowCount: r.affectedRows ?? r.rows.length }; } });
// Ann, Bob... each with a username, except 'noname'.
const adapter = {
  findMany: async ({ where: [{ operator, value }] }) => {
    assert.equal(operator, 'in');
    return value.filter((id) => id !== 'deleted').map((id) => ({ id, username: id === 'noname' ? null : id, displayUsername: id === 'ann' ? 'Ann' : id }));
  },
  findOne: async ({ model, where: [{ value }] }) => (model === 'userData'
    ? (value === 'bob' ? { data: { v: 1, unlocks: { 'wally-slayer': { at: '2026-12-01T00:00:00.000Z', seen: true } }, settings: { look: { avatar: 'wally' } } } } : null)
    : { id: value }),
};
const auth = { $context: Promise.resolve({ adapter }), api: { getSession: async ({ headers }) => { const id = headers.get('x-test-user'); return id ? { user: { id } } : null; } } };

const TODAY = '2026-12-31'; // a Thursday
let server;
// A fresh router each time: no lists kept from the test before.
test.beforeEach(async () => {
  await db.query('DELETE FROM mini_games');
  await db.query('DELETE FROM finished_games');
  const app = express();
  app.use('/mini', createMiniRouter(db, { auth, archive, today: () => TODAY }));
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
});
test.afterEach(() => server.close());
test.after(() => db.close());

async function get(path, user = null, game = 'starter') {
  path += `${path.includes('?') ? '&' : '?'}game=${game}`;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/mini/leaderboard${path}`, { headers: user ? { 'X-Test-User': user } : {} });
  return { status: res.status, body: await res.json() };
}
// Noon Eastern on the day itself, unless `at` says.
const add = (userId, day, margin, { at = `${day}T17:00:00Z`, endReason = 'wentOut', counts = true } = {}) => db.query(
  `INSERT INTO mini_games (id, token_hash, user_id, day, state, status, margin, won, counts, ended_at)
   VALUES ($1, $2, $3, $4, $5, 'ended', $6, $7, $8, $9)`,
  [crypto.randomUUID(), Buffer.from('x'), userId, day, { endReason }, margin, margin > 0, counts, at],
);
const brief = (rows) => rows.map((r) => [r.place, r.name, r.value]);

test('a day: best margin first, ties to whoever finished first, losses listed', async () => {
  await add('bob', TODAY, 40, { at: '2026-12-31T18:00:00Z' });
  await add('ann', TODAY, 40);
  await add('cat', TODAY, -12);
  await add('dan', TODAY, 71);
  const { status, body } = await get(`?date=${TODAY}`, 'bob');
  assert.equal(status, 200);
  assert.deepEqual(brief(body.rows), [[1, 'dan', 71], [2, 'Ann', 40], [3, 'bob', 40], [4, 'cat', -12]]);
  assert.equal(body.players, 4);
  assert.equal(body.you.place, 3);
  assert.equal(body.rows[2].avatar, 'wally');
  assert.ok(!JSON.stringify(body).includes('userId'));
  assert.equal((await get(`?date=${TODAY}`)).body.you, null);
});

test('left out: guests, replays, giving up, no username, gone accounts, days filled in later', async () => {
  await add('ann', '2026-12-30', 10);
  await add('ann', '2026-12-30', 90, { counts: false });
  await add(null, '2026-12-30', 80, { counts: null });
  await add('bob', '2026-12-30', 70, { endReason: 'resigned' });
  await add('noname', '2026-12-30', 60);
  await add('deleted', '2026-12-30', 60);
  await add('cat', '2026-12-30', 50, { at: '2026-12-31T09:00:00Z' }); // 4am the next day
  await add('dan', '2026-12-30', 5, { at: '2026-12-31T07:30:00Z' }); // 2:30am: still playing at midnight
  const { body } = await get('?date=2026-12-30', 'bob');
  assert.deepEqual(brief(body.rows), [[1, 'Ann', 10], [2, 'dan', 5]]);
  assert.equal(body.you, null);
  assert.equal(body.played, true);
  assert.equal((await get('?date=2026-12-30', 'eve')).body.played, false);
});

test('a week: Monday to Sunday, a loss is 0, ties to more days', async () => {
  assert.deepEqual(weekOf('2026-12-28'), { from: '2026-12-28', to: '2027-01-03' });
  assert.deepEqual(weekOf('2027-01-03'), { from: '2026-12-28', to: '2027-01-03' });
  await add('ann', '2026-12-27', 500); // the Sunday before
  await add('ann', '2026-12-28', 30);
  await add('ann', '2026-12-29', -45);
  await add('bob', '2026-12-28', 30);
  await add('cat', '2026-12-30', 20);
  await add('cat', TODAY, 25);
  const { body } = await get(`?week=${TODAY}`);
  assert.deepEqual(body.rows.map((r) => [r.name, r.value, r.days]), [['cat', 45, 2], ['Ann', 30, 2], ['bob', 30, 1]]);
});

test('you, below the first 50', async () => {
  for (let i = 0; i < 55; i++) await add(`p${i}`, TODAY, 200 - i);
  await add('ann', TODAY, 1);
  const { body } = await get('', 'ann');
  assert.equal(body.rows.length, 50);
  assert.equal(body.you.place, 56);
  assert.equal(body.players, 56);
});

test('the homepage: yesterday while today is quiet, unless you have played', async () => {
  assert.deepEqual((await get('/top')).body.rows, []);
  server.close(); // drop the empty lists just kept
  const app = express();
  app.use('/mini', createMiniRouter(db, { auth, archive, today: () => TODAY }));
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  for (const [who, m] of [['ann', 9], ['bob', 8], ['cat', 7], ['dan', 6]]) await add(who, '2026-12-30', m);
  await add('eve', TODAY, 3);
  const quiet = (await get('/top', 'ann')).body;
  assert.equal(quiet.from, '2026-12-30');
  assert.deepEqual(brief(quiet.rows), [[1, 'Ann', 9], [2, 'bob', 8], [3, 'cat', 7]]);
  const eve = (await get('/top', 'eve')).body;
  assert.equal(eve.from, TODAY);
  assert.equal(eve.you.place, 1);
});

test('a bad or future day is refused', async () => {
  for (const q of ['?date=2027-01-01', '?date=nope', '?date=2026-02-31', '?week=2027-01-04', '?date=2026-12-30&date=2026-12-29']) assert.equal((await get(q)).status, 400, q);
});

// A finished Daily Play game, saved the way real ones are.
const playDaily = (userId, day, you, wally, { at = `${day}T17:00:00Z`, endReason = 'wentOut', cheese = false } = {}) => saveFinished(archive, {
  id: crypto.randomUUID(), source: 'bot', mode: 'daily', lexicon: 'NWL23', dailyDate: day, endedAt: Date.parse(at), settings: null,
  seats: { 1: { userId, name: userId, guest: false, botId: null }, 2: { userId: null, name: 'Wally', guest: false, botId: 'wally' } },
  state: { history: [], endReason, final: { player1Score: you, player2Score: wally, winner: you > wally ? 'player' : 'bot' }, ...(cheese && { cheese: { 1: true } }) },
});

test('Daily Play: first game only, by margin, cheese listed and marked', async () => {
  await playDaily('ann', TODAY, 350, 420);
  await playDaily('ann', TODAY, 500, 300, { at: '2026-12-31T20:00:00Z' }); // a second go
  await playDaily('bob', TODAY, 450, 400, { cheese: true });
  await playDaily('cat', TODAY, 10, 40, { endReason: 'resigned' });
  await playDaily('dan', '2026-12-30', 480, 300, { at: '2026-12-31T17:00:00Z' }); // yesterday's, played today
  await add('eve', TODAY, 90); // Daily Starter
  const { body } = await get('', 'cat', 'play');
  assert.deepEqual(body.rows.map((r) => [r.place, r.name, r.value, r.cheese]), [[1, 'bob', 50, 1], [2, 'Ann', -70, 0]]);
  assert.equal(body.played, true);
  assert.deepEqual(brief((await get('')).body.rows), [[1, 'eve', 90]]);
  assert.equal((await get('?game=play&date=2026-12-30')).status, 400); // game twice
  assert.equal((await get('', null, 'chess')).status, 400);
});

test('Daily Play: a week adds up points, and a new game shows at once', async () => {
  await playDaily('ann', '2026-12-28', 350, 420);
  await playDaily('ann', TODAY, 300, 420, { cheese: true });
  await playDaily('bob', TODAY, 450, 400);
  const week = async () => (await get(`?week=${TODAY}`, null, 'play')).body.rows.map((r) => [r.name, r.value, r.days, r.cheese]);
  assert.deepEqual(await week(), [['Ann', 650, 2, 1], ['bob', 450, 1, 0]]);
  await playDaily('cat', TODAY, 700, 300);
  assert.deepEqual((await week())[0], ['cat', 700, 1, 0]);
});
