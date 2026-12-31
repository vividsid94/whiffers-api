// Which positions each player has already had simmed in Analysis today, so the
// daily allowance (gates.js DAILY.analysis) counts a position once however
// often it's asked about. Kept in memory: a restart forgets them, and going
// back to one then counts again.

import { createHash } from 'node:crypto';
import { today } from './usage.js';

// The board, the rack and the tiles unseen. A game's score doesn't matter.
export function positionKey(body) {
  const letters = (s) => [...String(s ?? '').toUpperCase()].sort().join('');
  return createHash('sha256').update(JSON.stringify([body.board ?? null, letters(body.rack), letters(body.unseen), body.lexicon ?? null])).digest('base64url');
}

export function createSeenPositions({ now = Date.now } = {}) {
  let day = null;
  let byUser = new Map();
  const forUser = (userId) => {
    const d = today(now());
    if (d !== day) { day = d; byUser = new Map(); }
    if (!byUser.has(userId)) byUser.set(userId, new Set());
    return byUser.get(userId);
  };
  return {
    has: (userId, key) => forUser(userId).has(key),
    add: (userId, key) => { forUser(userId).add(key); },
    forget: (userId, key) => { forUser(userId).delete(key); },
  };
}
