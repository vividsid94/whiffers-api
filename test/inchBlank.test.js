// Inch ranks a play made with a blank apart from the same play made with a
// real tile (they keep different racks, so Go ranks them differently).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankPlay } from '../games/inch.js';

const tile = (row, col, letter, isBlank = false) => ({ row, col, letter, isNew: true, isBlank });

// 20 candidates, best first. Rank 3 plays BE with a real E; rank
// 15 is the same squares and letters with the blank as the E.
function candidates() {
  return Array.from({ length: 20 }, (_, i) => ({
    isExchange: false,
    totalValue: 100 - i,
    tiles: i === 2 ? [tile(7, 7, 'B'), tile(7, 8, 'E')]
      : i === 14 ? [tile(7, 7, 'B'), tile(7, 8, 'E', true)]
        : [tile(i % 15, 0, 'A'), tile(i % 15, 1, 'X')],
  }));
}

test('a blank play gets its own rank, not the real-tile twin\'s', () => {
  const c = candidates();
  assert.equal(rankPlay(c, [{ row: 7, col: 7, letter: 'B', isBlank: false }, { row: 7, col: 8, letter: 'E', isBlank: true }]), 15);
  assert.equal(rankPlay(c, [{ row: 7, col: 8, letter: 'E', isBlank: false }, { row: 7, col: 7, letter: 'B', isBlank: false }]), 3);
});

test('a blank play Go never listed is past 40th, not the real-tile twin', () => {
  const c = candidates().filter((_, i) => i !== 14);
  assert.equal(rankPlay(c, [{ row: 7, col: 7, letter: 'B' }, { row: 7, col: 8, letter: 'E', isBlank: true }]), null);
});
