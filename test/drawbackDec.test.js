// Kevin's December changes (whiffers/DRAWBACKS_DEC_FEEDBACK.md) that can be
// checked without Go.
import test from 'node:test';
import assert from 'node:assert/strict';
import { devilTurnsLeft, endPenaltyOf, canFace, createDrawbackState, minefieldLosses } from '../games/drawbacks.js';
import { createState } from '../games/engine.js';
import { origPool } from '../rules/staticData.js';
import { toClientSnapshot } from '../games/view.js';

const turns = (...obeyed) => obeyed.map((o) => ({ player: 1, type: 'play', ...(o ? { obeyedDevil: true } : {}) }));

test('Devil: due every 4th turn; obeying on time starts a fresh 4', () => {
  assert.equal(devilTurnsLeft([], 1), 3);
  assert.equal(devilTurnsLeft(turns(false, false, false), 1), 0);
  assert.equal(devilTurnsLeft(turns(false, false, false, true), 1), 3);
});

test('Devil: obeying early adds 4 to the count', () => {
  // Obeyed on turn 2 (2 left then): 2 - 1 + 4 = 5 left. On turn 1: 6.
  assert.equal(devilTurnsLeft(turns(false, true), 1), 5);
  assert.equal(devilTurnsLeft(turns(true), 1), 6);
});

test('Devil: exchanging and passing leave the count alone', () => {
  const rest = [{ player: 1, type: 'exchange' }, { player: 1, type: 'pass' }];
  assert.equal(devilTurnsLeft(rest, 1), 3);
  assert.equal(devilTurnsLeft([...turns(false), ...rest], 1), 2);
  assert.equal(devilTurnsLeft([...turns(false, false, false), ...rest], 1), 0);
  // The other player's turns and the step-in opener don't count.
  assert.equal(devilTurnsLeft([{ player: 2 }, { player: 0, stepIn: true }], 1), 3);
});

function game(picks) {
  const state = createState({ mode: 'drawbacks', lexicon: 'NWL23', opponentId: 'wally', firstPlayer: 1, bag: origPool.split('') });
  return { ...state, drawbacks: createDrawbackState(picks) };
}

test('Pairs that can\'t face each other are never dealt', () => {
  const never = [[69, 103], [69, 104], [9, 3], [9, 15], [9, 41], [9, 58]];
  for (const [a, b] of never) {
    assert.equal(canFace(a, b), false);
    assert.equal(canFace(b, a), false);
  }
  assert.ok(canFace(9, 69));
  assert.ok(canFace(undefined, 9));
  for (let i = 0; i < 3000; i++) {
    for (const picks of [{}, { player: 9 }, { wally: 69 }]) {
      const { ids } = createDrawbackState(picks);
      assert.ok(canFace(ids[1], ids[2]));
      if (picks.player) assert.equal(ids[1], 9);
      if (picks.wally) assert.equal(ids[2], 69);
    }
  }
});

test('Chromophobia: 5 per uncovered bonus square; covering one takes 5 off', () => {
  const s = game({ player: 68, wally: 1 });
  const all = endPenaltyOf(s, 1);
  assert.equal(all % 5, 0);
  assert.ok(all >= 300);
  const board = s.board.map(r => [...r]);
  board[0][0] = 'A'; // a TWS
  assert.equal(endPenaltyOf({ ...s, board }, 1), all - 5);
  assert.equal(endPenaltyOf(s, 2), 0);
});

test('Blast Door: 10 marked squares (never the centre), 25 each until covered', () => {
  const s = game({ player: 70, wally: 1 });
  const marked = s.drawbacks.marked[1];
  assert.equal(marked.length, 10);
  assert.ok(!marked.some(([r, c]) => r === 7 && c === 7));
  assert.equal(endPenaltyOf(s, 1), 250);
  const board = s.board.map(r => [...r]);
  board[marked[0][0]][marked[0][1]] = 'Z';
  assert.equal(endPenaltyOf({ ...s, board }, 1), 225);
  // Only the holder sees them.
  assert.equal(toClientSnapshot('g', 1, s).drawbacks.marked.length, 10);
});

test('Divine Gift: your own gifted points stay hidden from you until the end', () => {
  const s = game({ player: 1, wally: 69 });
  const history = [{ player: 1, type: 'play', placed: [], words: ['QI'], score: 30, total: 30, giftBonus: 8, giftAfter: 8 }];
  const st = { ...s, history, scores: { 1: 30, 2: 0 }, drawbacks: { ...s.drawbacks, giftPoints: { 1: 8, 2: 0 } } };
  const view = toClientSnapshot('g', 1, st);
  assert.equal(view.scores.player1, 22);
  assert.equal(view.history[0].score, 22);
  assert.equal(view.history[0].total, 22);
  const over = toClientSnapshot('g', 1, { ...st, ended: true, final: { player1Score: 30, player2Score: 0, winner: 'player' } });
  assert.equal(over.scores.player1, 30);
  assert.equal(over.history[0].total, 30);
  assert.deepEqual(over.drawbacks.giftPoints, { mine: 8, theirs: 0 });
});

test('Minefield: its holder loses when either player puts a tile in the zone', () => {
  const zone = (holder) => ({ row: 0, col: 4, holder });
  const play = (player, row, col) => ({ type: 'play', player, placed: [{ row, col, letter: 'A' }] });
  const losers = (zones, entry) => minefieldLosses(zones, entry).map(l => l.player);
  assert.deepEqual(losers([zone(1)], play(1, 2, 6)), [1]);
  assert.deepEqual(losers([zone(1)], play(2, 0, 4)), [1]);
  assert.deepEqual(losers([zone(2)], play(1, 1, 5)), [2]);
  assert.deepEqual(losers([zone(1)], play(2, 3, 5)), []);
  assert.deepEqual(losers([zone(1)], play(2, 1, 7)), []);
  // Both hold it, and the zones overlap: both lose, so it cancels out.
  assert.deepEqual(losers([zone(1), zone(2)], play(2, 1, 5)), [1, 2]);
  assert.deepEqual(losers([zone(1)], { type: 'pass', player: 1 }), []);
});
