// Regicide / Decay / Goose Egg: what tiles are worth to whom (drawbacks.js
// changeValues, startTurnValues). No database or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { origPool } from '../rules/staticData.js';
import { createState, applyHumanPlay, applyExchange, applyPass, assertTileConservation } from '../games/engine.js';
import { createDrawbackState, changeValues, startTurnValues, applyOpeningDeal } from '../games/drawbacks.js';

function bagStartingWith(rack1, rack2) {
  const rest = origPool.split('');
  for (const t of [...rack1, ...rack2]) rest.splice(rest.indexOf(t), 1);
  return [...rack1, ...rack2, ...rest];
}

function drawbacksGame(rack1, rack2, picks) {
  const state = createState({
    mode: 'drawbacks', lexicon: 'NWL23', opponentId: 'wally',
    bag: bagStartingWith(rack1.split(''), rack2.split('')), firstPlayer: 1,
  });
  return { ...state, drawbacks: createDrawbackState(picks) };
}

const anyWord = () => true;
// One move, then what the server does around it (minus the Go calls).
const step = (before, after) => startTurnValues(changeValues(before, after));
const rackOf = (s, p) => [...(s.drawbacks.values?.[p]?.rack ?? [])].map(t => `${t.letter}${t.value}`).sort();
const boardOf = (s, p) => s.drawbacks.values?.[p]?.board ?? {};

test('Regicide: the highest tile is 0 for one turn, then everything is back to normal', () => {
  let s = applyOpeningDeal(drawbacksGame('QABCDEF', 'EEIRSTN', { player: 51, wally: 1 }));
  assert.deepEqual(rackOf(s, 1), ['Q0']);
  assert.deepEqual(startTurnValues(s), s); // once per turn

  // Play QA: the Q scores 0 on that play, but nothing stays 0 afterwards.
  let next = changeValues(s, applyHumanPlay(s, [{ row: 7, col: 7, letter: 'Q' }, { row: 7, col: 8, letter: 'A' }], anyWord));
  assert.deepEqual(rackOf(next, 1), []);
  assert.deepEqual(boardOf(next, 1), {});
  assertTileConservation(next);

  // Wally passes; your next turn zeroes your highest tile again.
  next = step(next, applyPass(next, 2));
  assert.equal(next.drawbacks.values[1].rack.length, 1);
  const zeroed = next.drawbacks.values[1].rack[0];
  assert.equal(zeroed.value, 0);

  // Exchanging it: back to normal, nothing followed into the bag.
  s = next;
  next = changeValues(s, applyExchange(s, 1, [zeroed.letter]));
  assert.deepEqual(next.drawbacks.regicideBag, []);
  assert.deepEqual(rackOf(next, 1), []);
});

test('Regicide: a tie for the highest tile is broken at random', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const s = applyOpeningDeal(drawbacksGame('ABCMEIO', 'EEIRSTN', { player: 51, wally: 1 }));
    // B, C and M are all worth 3.
    const [zeroed] = s.drawbacks.values[1].rack;
    assert.equal(zeroed.value, 0);
    assert.ok('BCM'.includes(zeroed.letter));
    seen.add(zeroed.letter);
  }
  assert.ok(seen.size > 1);
});

test('Decay: kept tiles lose a point each turn, below 0 too; played ones go back to normal; exchanging restores', () => {
  let s = drawbacksGame('CATSDOG', 'EEIRSTN', { player: 52, wally: 1 });
  let next = step(s, applyPass(s, 1));
  assert.deepEqual(rackOf(next, 1), ['A0', 'C2', 'D1', 'G1', 'O0', 'S0', 'T0']);
  next = step(next, applyPass(next, 2));

  s = next;
  next = step(s, applyHumanPlay(s, [
    { row: 7, col: 6, letter: 'C' }, { row: 7, col: 7, letter: 'A' }, { row: 7, col: 8, letter: 'T' },
  ], anyWord));
  // Played tiles go back to their normal value on the board, for both.
  for (const p of [1, 2]) assert.deepEqual(boardOf(next, p), {});
  // S D O G kept again: D and G drop to 0; S and O go below 0.
  assert.deepEqual(rackOf(next, 1).filter(t => 'SDOG'.includes(t[0])), ['D0', 'G0', 'O-1', 'S-1']);
  assertTileConservation(next);

  s = step(next, applyPass(next, 2));
  next = step(s, applyExchange(s, 1, ['G']));
  assert.ok(!rackOf(next, 1).includes('G0') || next.racks[1].filter(l => l === 'G').length > 1);
  assert.equal(next.drawbacks.regicideBag.length, 0);
});

test('Goose Egg: 2 random tiles are 0 for one turn, then everything is back to normal', () => {
  let s = applyOpeningDeal(drawbacksGame('CATSDOG', 'EEIRSTN', { player: 64, wally: 1 }));
  assert.equal(rackOf(s, 1).length, 2);
  assert.ok(rackOf(s, 1).every(t => t.endsWith('0')));

  // After your turn nothing stays 0; your next turn picks 2 again (not 4).
  let next = changeValues(s, applyPass(s, 1));
  assert.deepEqual(rackOf(next, 1), []);
  next = step(next, applyPass(next, 2));
  assert.equal(rackOf(next, 1).length, 2);
});

test('Decay: the copy you chose is the one that leaves your rack', () => {
  const s = drawbacksGame('CIITDOG', 'EEARSTN', { player: 52, wally: 1 });
  s.drawbacks.values = { 1: { rack: [{ letter: 'I', value: -2 }], board: {} } };
  const play = (copyValues) => rackOf(changeValues(s, applyHumanPlay(s, [
    { row: 7, col: 7, letter: 'I' }, { row: 7, col: 8, letter: 'T' },
  ], anyWord, { extra: copyValues ? { copyValues } : {} })), 1).filter(t => t[0] === 'I');
  assert.deepEqual(play([-2, 1]), ['I0']); // the -2 one played: the 1 stays, and loses a point
  assert.deepEqual(play([1, 1]), ['I-3']);
  assert.deepEqual(play(null), ['I-3']); // nothing chosen: the highest
});
