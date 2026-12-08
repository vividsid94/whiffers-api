// Your 3 game slots (signed in): games against a bot AND friend games count
// together. A friend game counts from the moment you create its invite (an
// open invite holds a slot until it's joined, cancelled or expires - so a
// friend joining later can never push you to 4). Guests have no slots: they
// can't come back to a game anyway.
//
// Checked when a game starts any way at all: a new bot game (games/
// routes.js), an invite, joining one, a rematch, sending or accepting a
// challenge (mp/routes.js). "Your games" (/games/mine) lists them all.

import { findActiveGamesForUser } from './repo.js';
import { isOutOfTime } from './botClock.js';

export const MAX_ACTIVE_GAMES = 3;

export const TOO_MANY_GAMES = {
  error: 'too_many_games',
  reason: `You already have ${MAX_ACTIVE_GAMES} games going. Finish one before starting another.`,
};

// gamesPool: the bot games' database. mpStore: multiplayer's store (with
// listForUser). Either may be missing (a test with only one side).
export function createSlots({ gamesPool = null, mpStore = null, now = Date.now } = {}) {
  // Bot games still going (out of time = over, even before the sweep saves it).
  async function botGames(userId) {
    if (!gamesPool) return [];
    const t = now();
    return (await findActiveGamesForUser(gamesPool, userId)).filter((r) => !r.state.ended && !isOutOfTime(r.state, t));
  }
  // Friend games going, plus your own open invites.
  async function friendGames(userId) {
    if (!mpStore?.listForUser) return [];
    const t = now();
    return (await mpStore.listForUser(userId)).filter((g) => g.status === 'active'
      || (g.status === 'waiting' && g.code && g.expiresAt > t && g.seats[1]?.userId === userId));
  }
  async function used(userId) {
    const [b, f] = await Promise.all([botGames(userId), friendGames(userId)]);
    return b.length + f.length;
  }
  const isFull = async (userId) => !!userId && (await used(userId)) >= MAX_ACTIVE_GAMES;
  return { botGames, friendGames, used, isFull, max: MAX_ACTIVE_GAMES };
}
