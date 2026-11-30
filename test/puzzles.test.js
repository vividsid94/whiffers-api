// Puzzle results (auth/puzzles.js): what's accepted, how totals add up, the
// per-player limit, and saving through the adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanResult, addResult, emptyPuzzleStats, createPuzzleLimiter, recordPuzzleResult, readPuzzleStats } from '../auth/puzzles.js';

test('cleanResult accepts real results and trims the rest', () => {
  assert.equal(cleanResult(null), null);
  assert.equal(cleanResult({ kind: 'chess', solved: true }), null);
  assert.equal(cleanResult({ kind: 'equity', solved: 'yes' }), null);

  const r = cleanResult({ kind: 'equity', solved: true, difficulty: 'hard', hints: 9, wrongGuesses: -2, ms: 12345.6, lexicon: 'NWL23', extra: 1 });
  assert.deepEqual(r, { kind: 'equity', difficulty: 'hard', solved: true, hints: 5, wrongGuesses: 0, ms: 12345, lexicon: 'NWL23' });

  // Unknown difficulty -> untagged; endgames never carry difficulty or hints.
  assert.equal(cleanResult({ kind: 'equity', solved: false, difficulty: 'insane' }).difficulty, null);
  const e = cleanResult({ kind: 'endgame', solved: true, difficulty: 'easy', hints: 3, lexicon: 'nope!' });
  assert.equal(e.difficulty, null);
  assert.equal(e.hints, 0);
  assert.equal(e.lexicon, null);
});

test('addResult: tried, solved, and solved without hints, per difficulty', () => {
  let s = emptyPuzzleStats();
  s = addResult(s, { kind: 'equity', difficulty: 'hard', solved: true, hints: 0 });
  s = addResult(s, { kind: 'equity', difficulty: 'hard', solved: true, hints: 2 });
  s = addResult(s, { kind: 'equity', difficulty: 'hard', solved: false, hints: 4 });
  s = addResult(s, { kind: 'equity', difficulty: null, solved: true, hints: 0 });
  s = addResult(s, { kind: 'endgame', difficulty: null, solved: true, hints: 0 });
  s = addResult(s, { kind: 'endgame', difficulty: null, solved: false, hints: 0 });
  assert.deepEqual(s.equity.hard, { tried: 3, solved: 2, clean: 1 });
  assert.deepEqual(s.equity.untagged, { tried: 1, solved: 1, clean: 1 });
  assert.deepEqual(s.equity.easy, { tried: 0, solved: 0, clean: 0 });
  assert.deepEqual(s.endgame, { tried: 2, solved: 1 });
});

test('the limiter allows a burst per minute, then waits', () => {
  let now = 0;
  const allow = createPuzzleLimiter({ perMinute: 3, clock: () => now });
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('a')], [true, true, true, false]);
  assert.equal(allow('b'), true); // per player
  now = 61_000;
  assert.equal(allow('a'), true);
});

function fakeAuth() {
  const tables = { puzzleResult: [], puzzleStats: [] };
  const matches = (row, where) => where.every((w) => row[w.field] === w.value);
  const adapter = {
    async findOne({ model, where }) { return tables[model].find((r) => matches(r, where)) ?? null; },
    async create({ model, data }) { tables[model].push(structuredClone(data)); return data; },
    async update({ model, where, update }) { tables[model] = tables[model].map((r) => (matches(r, where) ? { ...r, ...structuredClone(update) } : r)); },
  };
  return { tables, auth: { $context: Promise.resolve({ adapter }) } };
}

test('recordPuzzleResult saves the result and keeps running totals', async () => {
  const { auth, tables } = fakeAuth();
  assert.deepEqual(await readPuzzleStats(auth, 'u1'), emptyPuzzleStats());

  await recordPuzzleResult(auth, 'u1', cleanResult({ kind: 'equity', solved: true, difficulty: 'easy', hints: 0, wrongGuesses: 1, ms: 9000 }));
  await recordPuzzleResult(auth, 'u1', cleanResult({ kind: 'equity', solved: false, difficulty: 'easy', hints: 5 }));
  await recordPuzzleResult(auth, 'u1', cleanResult({ kind: 'endgame', solved: true }));
  await recordPuzzleResult(auth, 'u2', cleanResult({ kind: 'endgame', solved: false }));

  assert.equal(tables.puzzleResult.length, 4);
  assert.equal(tables.puzzleResult[0].wrongGuesses, 1);
  assert.equal(tables.puzzleStats.length, 2);
  const s = await readPuzzleStats(auth, 'u1');
  assert.deepEqual(s.equity.easy, { tried: 2, solved: 1, clean: 1 });
  assert.deepEqual(s.endgame, { tried: 1, solved: 1 });
  assert.deepEqual((await readPuzzleStats(auth, 'u2')).endgame, { tried: 1, solved: 0 });
});
