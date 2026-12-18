// Your game slots (signed in; 3, or 10 with Whiffers+): games against a bot AND friend games count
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
import { hasPlus } from '../auth/plan.js';

export const MAX_ACTIVE_GAMES = 3;
export const MAX_ACTIVE_GAMES_PLUS = 10;

// How many games someone may have going (a Better Auth user, or null).
export const maxGamesFor = (user) => (hasPlus(user) ? MAX_ACTIVE_GAMES_PLUS : MAX_ACTIVE_GAMES);

export const tooManyGames = (max = MAX_ACTIVE_GAMES) => ({
  error: 'too_many_games',
  reason: `You already have ${max} games going. Finish one before starting another.`,
});
export const TOO_MANY_GAMES = tooManyGames();

// gamesPool: the bot games' database. mpStore: multiplayer's store (with
// listForUser). Either may be missing (a test with only one side).
// auth: Better Auth, to look up someone's plan (none: everyone gets 3).
export function createSlots({ gamesPool = null, mpStore = null, auth = null, now = Date.now } = {}) {
  async function maxFor(userId) {
    if (!auth || !userId) return MAX_ACTIVE_GAMES;
    try {
      const ctx = await auth.$context;
      return maxGamesFor(await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: userId }] }));
    } catch {
      return MAX_ACTIVE_GAMES;
    }
  }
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
  const isFull = async (userId) => {
    if (!userId) return false;
    const [n, max] = await Promise.all([used(userId), maxFor(userId)]);
    return n >= max;
  };
  return { botGames, friendGames, used, isFull, maxFor, max: MAX_ACTIVE_GAMES };
}
