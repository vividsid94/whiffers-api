// Kevin's drawbacks of 2026-12-31 that live on the server: Scorched Earth's
// squares and Demolition Derby's bombs (the rest is judged by Go).
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOpeningDeal, blowUp, createDrawbackState, startTurnSquares } from '../games/drawbacks.js';
import { applyPass, assertTileConservation, createState } from '../games/engine.js';
import { origPool } from '../rules/staticData.js';
import { toClientSnapshot } from '../games/view.js';

const SCORCHED_EARTH = 73;
const DEMOLITION_DERBY = 74;

function game(player, wally = 1, firstPlayer = 1) {
  const s = createState({ mode: 'drawbacks', lexicon: 'NWL23', opponentId: 'wally', firstPlayer, bag: origPool.split('') });
  return applyOpeningDeal({ ...s, drawbacks: createDrawbackState({ player, wally }) });
}
const pass = (s) => startTurnSquares(applyPass(s, s.currentPlayer));

test('Scorched Earth: 2 more squares after each opponent turn, for good, only shown to the holder', () => {
  let s = game(SCORCHED_EARTH);
  assert.equal(s.drawbacks.burned, undefined); // you go first: nothing yet
  s = pass(s);
  assert.equal(s.drawbacks.burned, undefined);
  s = pass(s);
  const first = s.drawbacks.burned[1];
  assert.equal(first.length, 2);
  assert.equal(startTurnSquares(s), s); // once per turn
  s = pass(pass(s));
  assert.equal(s.drawbacks.burned[1].length, 4);
  assert.deepEqual(s.drawbacks.burned[1].slice(0, 2), first);
  assert.equal(new Set(s.drawbacks.burned[1].map(String)).size, 4);
  assert.equal(toClientSnapshot('g', 1, s).drawbacks.burned.length, 4);
  assert.equal(toClientSnapshot('g', 1, s, { seat: 2 }).drawbacks.burned.length, 0);
  assert.equal(game(SCORCHED_EARTH, 1, 2).drawbacks.burned, undefined);
});

test('Demolition Derby: a bomb each of your turns; you see how many, not where', () => {
  let s = game(DEMOLITION_DERBY);
  assert.equal(s.drawbacks.bombs[1].length, 1);
  s = pass(pass(s));
  assert.equal(s.drawbacks.bombs[1].length, 2);
  const [bomb] = s.drawbacks.bombs[1];
  const mine = toClientSnapshot('g', 1, s).drawbacks;
  assert.equal(mine.bombCount, 2);
  assert.equal(mine.bombs, undefined);
  assert.equal(toClientSnapshot('g', 1, s, { seat: 2 }).drawbacks.bombCount, 0);
  // The opponent covers one: it's gone.
  const board = s.board.map(r => [...r]);
  board[bomb[0]][bomb[1]] = 'A';
  assert.equal(startTurnSquares({ ...s, board }).drawbacks.bombs[1].length, 1);
});

test('Demolition Derby: hitting a bomb exchanges the tiles for no points', () => {
  const s = game(DEMOLITION_DERBY);
  s.drawbacks.bombs = { 1: [[7, 8], [0, 0]] };
  const letters = s.racks[1].slice(0, 3);
  const tiles = letters.map((letter, i) => ({ row: 7, col: 7 + i, letter, isBlank: false }));
  assert.equal(blowUp(s, 1, tiles.slice(0, 1), 'X'), null); // misses
  assert.equal(blowUp(s, 2, tiles, 'X'), null); // the opponent's play
  const next = blowUp(s, 1, tiles, 'ABC');
  const last = next.history.at(-1);
  assert.equal(last.type, 'exchange');
  assert.deepEqual(last.exchanged, letters);
  assert.equal(next.scores[1], 0);
  assert.equal(next.currentPlayer, 2);
  assert.equal(next.racks[1].length, 7);
  assert.deepEqual(next.drawbacks.bombs[1], [[0, 0]]);
  assert.deepEqual(next.board, s.board);
  assertTileConservation(next);
  // The holder is told; the opponent just sees an exchange.
  assert.equal(toClientSnapshot('g', 1, next).history[0].blownUp.word, 'ABC');
  assert.equal(toClientSnapshot('g', 1, next, { seat: 2 }).history[0].blownUp, undefined);
});

test('Demolition Derby: with the bag nearly or quite empty the tiles still come back', () => {
  for (const left of [0, 2]) {
    const s = game(DEMOLITION_DERBY);
    s.bag = s.bag.slice(0, left);
    s.drawbacks.bombs = { 1: [[7, 7]] };
    const all = [...s.bag, ...s.racks[1]].sort();
    const tiles = s.racks[1].slice(0, 4).map((l, i) => ({ row: 7, col: 7 + i, letter: l, isBlank: false }));
    const next = blowUp(s, 1, tiles, 'ABCD');
    assert.equal(next.racks[1].length, 7);
    assert.equal(next.bag.length, left);
    assert.deepEqual([...next.bag, ...next.racks[1]].sort(), all);
    assert.equal(next.ended, false);
  }
});
