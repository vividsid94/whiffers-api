// node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { pointsFor, pointsToNext, levelAt } from '../auth/levels.js';
import { mergeData } from '../auth/userData.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T17:00:00Z'); // noon Eastern
const game = (o = {}) => ({
  endedAt: T0, endReason: 'wentOut', moves: 24, result: 'loss', offRecord: false, coached: false, dailyDate: null, ...o,
  opponent: { kind: 'bot', botId: o.bot ?? 'wally' }, you: { score: 300, cheese: !!o.cheese }, them: { score: 320 },
});
const pts = (...lines) => pointsFor({ lines });

test('levels: the totals in LEVELS_PLAN.md', () => {
  for (const [level, total] of [[2, 60], [3, 130], [5, 300], [10, 900], [15, 1750], [20, 2850], [25, 4200], [30, 5800], [40, 9750], [50, 14700], [75, 31450], [100, 54450]]) {
    assert.equal(levelAt(total), level);
    assert.equal(levelAt(total - 1), level - 1);
    assert.equal(pointsToNext(total - 1, level - 1), 1);
  }
  assert.equal(levelAt(0), 1);
});

test('finishing a game: 10, for the first 3 a day', () => {
  assert.equal(pts(game()), 10);
  assert.equal(pts(...Array.from({ length: 8 }, () => game())), 30);
  assert.equal(pts(game(), game({ endedAt: T0 + DAY })), 20);
});

test('beating a bot: once ever, then once a day', () => {
  const win = (o) => game({ result: 'win', ...o });
  assert.equal(pts(win()), 310);
  assert.equal(pts(win(), win()), 320); // same day: only the finish
  assert.equal(pts(win(), win({ endedAt: T0 + DAY })), 370);
  assert.equal(pts(win({ endedAt: T0 + DAY }), win()), 370); // any order
  assert.equal(pts(win({ bot: 'beginner' }), win({ bot: 'beginner', endedAt: T0 + DAY })), 45);
  assert.equal(pts(win({ cheese: true })), 10);
  assert.equal(pts(win({ coached: true })), 10);
});

test('beating a friend is only a finished game', () => {
  const l = game({ result: 'win' });
  l.opponent = { kind: 'player', botId: null };
  assert.equal(pts(l), 10);
});

test('games that do not count', () => {
  assert.equal(pts(game({ offRecord: true, result: 'win' })), 0);
  for (const endReason of ['resigned', 'abandoned', 'timeout']) {
    assert.equal(pts(game({ endReason })), 0);
    assert.equal(pts(game({ endReason, result: 'win', moves: 2 })), 0);
    assert.equal(pts(game({ endReason, result: 'win', bot: 'nobody' })), 10);
  }
});

test('unlocks: 40 each, made-up ones ignored', () => {
  assert.equal(pointsFor({ unlocks: { disco: {}, lost: {}, 'not-real': {} } }), 80);
});

test('daily streak: 50 for every 7 days, either daily, gaps start over', () => {
  const starters = (from, n) => Array.from({ length: n }, (_, i) => {
    const endedAt = T0 + (from + i) * DAY;
    return { day: new Date(endedAt).toISOString().slice(0, 10), endedAt, endReason: 'wentOut' };
  });
  assert.equal(pointsFor({ starters: starters(0, 6) }), 0);
  assert.equal(pointsFor({ starters: starters(0, 14) }), 100);
  assert.equal(pointsFor({ starters: [...starters(0, 6), ...starters(7, 6)] }), 0);
  assert.equal(pointsFor({ starters: [...starters(0, 7), ...starters(8, 7)] }), 100);
  // The regular Daily fills the gap.
  const daily = game({ endedAt: T0 + 6 * DAY, dailyDate: '2026-12-07' });
  assert.equal(pointsFor({ lines: [daily], starters: starters(0, 6) }), 60);
});

test('a device cannot set its level, only that it has seen one', () => {
  const stored = { v: 1, level: 12, levelSeen: 9 };
  assert.deepEqual(mergeData(stored, { level: 99, levelSeen: 12 }), { v: 1, level: 12, levelSeen: 12 });
  assert.deepEqual(mergeData(stored, { levelSeen: 99 }), { v: 1, level: 12, levelSeen: 12 });
  assert.deepEqual(mergeData(stored, { levelSeen: 3 }), stored);
  assert.equal(mergeData({}, { level: 99, levelSeen: 99 }).level, undefined);
});
