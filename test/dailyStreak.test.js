// The daily streak (games/dailyStreak.js), and /me/daily and the profile's
// Daily Starter line over HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { dailyStreak } from '../games/dailyStreak.js';
import { getTodayDateKey } from '../games/daily.js';
import { createPgArchive, ensureArchiveSchema } from '../games/archive.js';
import { countedMinis, ensureMiniSchema } from '../mini/repo.js';
import { mountAuth } from '../auth/mount.js';

// Finished at that time on that day, New York (EST, UTC-5).
const on = (day, at = '20:00', playedOn = day) => ({ day, endedAt: Date.parse(`${playedOn}T${at}:00-05:00`) });

test('days in a row, counting today once it is played', () => {
  const days = [on('2027-01-03'), on('2027-01-02'), on('2027-01-01'), on('2026-12-30')];
  assert.equal(dailyStreak(days, '2027-01-03'), 3);
  assert.equal(dailyStreak(days, '2027-01-04'), 3); // not played yet today
  assert.equal(dailyStreak(days, '2027-01-05'), 0); // missed a day
  assert.equal(dailyStreak([], '2027-01-05'), 0);
});

test('both dailies on one day are one day', () => {
  assert.equal(dailyStreak([on('2027-01-02'), on('2027-01-02', '09:00'), on('2027-01-01')], '2027-01-02'), 2);
});

test('an old day played later does not fill a gap; just past midnight still counts', () => {
  assert.equal(dailyStreak([on('2027-01-03'), on('2027-01-02', '12:00', '2027-01-03'), on('2027-01-01')], '2027-01-03'), 1);
  assert.equal(dailyStreak([on('2027-01-02', '00:20', '2027-01-03'), on('2027-01-01')], '2027-01-03'), 2);
});

test('the clocks changing does not break it', () => {
  const days = ['2027-03-15', '2027-03-14', '2027-03-13'].map((d) => ({ day: d, endedAt: Date.parse(`${d}T20:00:00Z`) }));
  assert.equal(dailyStreak(days, '2027-03-15'), 3);
});

test('/me/daily puts both dailies together, and the profile shows Daily Starter apart', async (t) => {
  const db = new PGlite();
  const pool = { query: (sql, args) => (args ? db.query(sql, args) : db.exec(sql).then((r) => r.at(-1))) };
  await ensureArchiveSchema(pool);
  await ensureMiniSchema(db);
  const user = { id: 'u-ann', username: 'ann', displayUsername: 'Ann' };
  const auth = {
    api: { getSession: async ({ headers }) => (headers.get('x-test-user') ? { user } : null) },
    $context: Promise.resolve({ adapter: { findOne: async ({ model }) => (model === 'user' ? user : null) } }),
    handler: async () => new Response('', { status: 404 }),
  };
  const app = express();
  mountAuth(app, auth, process.env, { archive: createPgArchive(pool), minis: (id) => countedMinis(db, id) });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  t.after(async () => { server.close(); await db.close(); });
  const get = async (path, headers = {}) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers }); return { status: r.status, body: await r.json() }; };

  const today = getTodayDateKey();
  const back = (n) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
  const line = (day, endReason) => ({ v: 2, feats: [], mode: 'daily', dailyDate: day, endReason, endedAt: Date.parse(`${day}T17:00:00Z`), result: 'loss', bingos: 0, opponent: { name: 'Wally', kind: 'bot', botId: 'wally' }, you: { score: 300 }, them: { score: 400 } });
  const archived = (day, endReason, mode = 'daily') => db.query(
    'INSERT INTO finished_games (id, source, mode, seat1_user_id, ended_at, data, seat1_line) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [crypto.randomUUID(), 'bot', mode, user.id, `${day}T17:00:00Z`, {}, { ...line(day, endReason), mode, dailyDate: mode === 'daily' ? day : null }]);
  const mini = (day, { won = true, endReason = 'wentOut', counts = true } = {}) => db.query(
    "INSERT INTO mini_games (id, token_hash, user_id, day, state, status, won, counts, ended_at) VALUES ($1, $2, $3, $4, $5, 'ended', $6, $7, $8)",
    [crypto.randomUUID(), Buffer.from('x'), user.id, day, { endReason }, won, counts, `${day}T17:00:00Z`]);
  await archived(back(1), 'wentOut');
  await archived(back(4), 'resigned');
  await archived(back(0), 'wentOut', 'classic');
  await mini(back(2));
  await mini(back(3), { won: false });
  await mini(back(3), { counts: false });

  assert.equal((await get('/me/daily')).status, 401);
  const { body } = await get('/me/daily', { 'X-Test-User': '1' });
  assert.deepEqual(body, { streak: 3, play: [back(1)], starter: [back(2), back(3)] });

  const profile = (await get('/profiles/ann')).body;
  assert.deepEqual(profile.starter, { games: 2, wins: 1 });
  assert.equal(profile.stats.modes.daily.games, 2); // Daily Starter isn't in these
});
