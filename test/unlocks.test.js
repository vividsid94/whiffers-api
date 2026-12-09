// node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { featsForSeat, unlocksFromLines } from '../auth/unlocks.js';
import { lineForSeat } from '../games/archive.js';
import { mergeData, cleanData } from '../auth/userData.js';

const play = (player, words, score, total, extra = {}) => ({ player, type: 'play', placed: extra.placed ?? [], words, score, total, isBingo: !!extra.isBingo });

function record({ history, p1, p2, winner, endReason = 'wentOut', botId = 'wally', mode = 'classic', cheese, drawbacks, clock, dailyDate = null, endedAt = 1_000 }) {
  return {
    id: 'g', source: 'bot', mode, lexicon: 'NWL23', dailyDate, endedAt, settings: null,
    seats: { 1: { userId: 'u1', name: 'Me' }, 2: { botId, name: botId } },
    state: { history, endReason, final: { player1Score: p1, player2Score: p2, winner }, cheese, drawbacks, clock },
  };
}

test('one-game feats', () => {
  const r = record({
    history: [
      play(1, ['RETAINED'], 80, 80, { isBingo: true, placed: [{ row: 0, col: 0 }, { row: 0, col: 7 }] }),
      play(2, ['QI'], 20, 20),
      play(1, ['WHIFFED'], 30, 110),
      play(1, ['ABCDEFGHIJ'], 520, 630, { isBingo: true }),
    ],
    p1: 630, p2: 20, winner: 'player', clock: { remaining: { 1: 4000, 2: 0 } },
  });
  const feats = featsForSeat(r, 1);
  for (const f of ['six-hundred', 'opening-salvo', 'out-in-style', 'triple-triple', 'big-fish', 'say-the-name', 'buzzer-beater']) {
    assert.ok(feats.includes(f), f);
  }
  assert.ok(!feats.includes('bingo-machine'));
});

test('white flag and stalemate', () => {
  const r = record({ history: [play(2, ['QI'], 20, 20), { player: 1, type: 'resign', placed: [], words: [], score: 0, total: 0 }], p1: 0, p2: 20, winner: 'bot', endReason: 'resigned' });
  assert.ok(featsForSeat(r, 1).includes('white-flag'));
  const s = record({ history: [], p1: 0, p2: 0, winner: null, endReason: 'sixScoreless' });
  assert.ok(featsForSeat(s, 1).includes('stalemate'));
});

test('across games: ladder, Dear Diana, comebacks, losses', () => {
  const lines = [];
  let t = 1;
  const add = (opts) => lines.push(lineForSeat(record({ ...opts, endedAt: t++ }), 1));
  for (const bot of ['beginner', 'intermediate', 'allstar', 'diana', 'wally']) {
    add({ botId: bot, history: [play(1, ['CAT'], 10, 10)], p1: 400, p2: 395, winner: 'player' });
  }
  for (let i = 0; i < 4; i++) add({ botId: 'diana', history: [], p1: 300, p2: 200, winner: 'player' });
  add({ botId: 'wally', history: [play(2, ['ZAX'], 160, 160), play(1, ['CAT'], 200, 200)], p1: 450, p2: 280, winner: 'player' });
  add({ botId: 'novice', history: [], p1: 200, p2: 300, winner: 'bot', cheese: { 1: true } });
  const u = unlocksFromLines(lines);
  for (const id of ['first-whiff', 'climbing-the-ladder', 'wally-slayer', 'dear-diana', 'photo-finish', 'comeback-kid', 'houdini', 'wallys-nightmare', 'lockdown', 'novice-mistake', 'training-wheels', 'say-cheese']) {
    assert.ok(u[id], id);
  }
  assert.equal(u['first-whiff'], new Date(1).toISOString(), 'earliest game');
});

test('saved progress keeps every unlock and the earliest time', () => {
  const a = cleanData({ unlocks: { disco: { at: '2026-01-02T00:00:00.000Z', seen: true }, 'BAD ID': { at: 'x' } } });
  assert.deepEqual(Object.keys(a.unlocks), ['disco']);
  const m = mergeData(a, { unlocks: { disco: { at: '2026-01-01T00:00:00.000Z' }, lost: { at: '2026-01-03T00:00:00.000Z' } } });
  assert.equal(m.unlocks.disco.at, '2026-01-01T00:00:00.000Z');
  assert.equal(m.unlocks.disco.seen, true);
  assert.ok(m.unlocks.lost);
});

test('games-played milestones count every ended game except abandoned ones', () => {
  const lines = [];
  for (let i = 1; i <= 12; i++) {
    lines.push(lineForSeat(record({ history: [], p1: 100, p2: 200, winner: 'bot', endReason: i === 1 ? 'abandoned' : 'resigned', endedAt: i }), 1));
  }
  const u = unlocksFromLines(lines);
  assert.equal(u['ten-games'], new Date(11).toISOString(), 'the tenth that counts');
  assert.equal(u['fifty-games'], undefined);
});
