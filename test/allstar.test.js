import test from 'node:test';
import assert from 'node:assert/strict';
import { getOpponent, pickBotMove, candidatesNeeded, OPPONENTS } from '../rules/opponents.js';

const play = (id, newTiles) => ({ id, tiles: Array.from({ length: newTiles }, () => ({ isNew: true })) });
const allStar = getOpponent('allstar');

test('All-Star plays one of the top three', () => {
  const list = [play('a', 3), play('b', 2), play('c', 4), play('d', 1)];
  assert.equal(pickBotMove(allStar, list, () => 0).id, 'a');
  assert.equal(pickBotMove(allStar, list, () => 0.5).id, 'b');
  assert.equal(pickBotMove(allStar, list, () => 0.99).id, 'c');
});

test('All-Star never passes up a bingo', () => {
  const list = [play('a', 3), play('b', 2), play('c', 4), play('bingo', 7), play('bingo2', 7)];
  for (const r of [0, 0.5, 0.99]) assert.equal(pickBotMove(allStar, list, () => r).id, 'bingo');
  // Its pick is already a bingo: keep it.
  const two = [play('x', 2), play('b1', 7), play('b2', 7)];
  assert.equal(pickBotMove(allStar, two, () => 0.99).id, 'b2');
});

test('Rookie and Pro keep their ranks; Novice is retired but still known', () => {
  const list = Array.from({ length: 20 }, (_, i) => play(String(i + 1), 2));
  assert.equal(pickBotMove(getOpponent('beginner'), list).id, '15');
  assert.equal(pickBotMove(getOpponent('intermediate'), list).id, '5');
  assert.equal(getOpponent('beginner').name, 'Rookie');
  assert.equal(getOpponent('intermediate').name, 'Pro');
  assert.equal(getOpponent('novice').retired, true);
  assert.equal(candidatesNeeded(allStar), 40);
  assert.ok(OPPONENTS.some((o) => o.id === 'allstar'));
});
