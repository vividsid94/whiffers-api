// Direct challenges (design/__challenges.html in the frontend repo): a
// signed-in player challenges a friend (auth/friends.js) or someone they've
// already finished a game with, who's online right now; the other player gets a popup and has 60 seconds
// to accept. Accepting starts an ordinary friend game (routes.js).
//
// Who's online comes from the socket hub's lobby (hub.js); who you've
// played from your saved games (games/archive.js); each player's settings
// (show me as online, allow challenges, blocked people) from their saved
// progress (auth/userData.js readSocial). Pending challenges are kept in
// memory - there's one API instance, and a challenge only lives a minute.

import crypto from 'crypto';
import { identityFrom, publicIdentity } from '../auth/looks.js';
import { DEFAULT_SOCIAL, readSocial, readUserData } from '../auth/userData.js';
import { friendshipsFor } from '../auth/friends.js';
import { publicUser } from '../auth/mount.js';

export const CHALLENGE_TTL_MS = 60_000;
// After a "Not now" (or no answer), the same person can't be challenged
// again by you for this long.
export const RECHALLENGE_COOLDOWN_MS = 2 * 60_000;

// The people a player has finished games with (both signed in), with the
// record against each, most recent first. From their saved-game lines.
export async function opponentsOf(archive, userId) {
  if (!archive) return [];
  const lines = await archive.linesForUser(userId);
  const byId = new Map();
  for (const g of lines) {
    const id = g.opponent?.kind === 'player' ? g.opponent.userId : null;
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, { userId: id, savedName: g.opponent.name, wins: 0, losses: 0, draws: 0, games: 0, lastPlayedAt: g.endedAt });
    const p = byId.get(id);
    p.games++;
    p[g.result === 'win' ? 'wins' : g.result === 'loss' ? 'losses' : 'draws']++;
  }
  return [...byId.values()];
}

// What a player looks like to others right now: hidden counts as offline.
export async function visibleStatus(auth, hub, userId) {
  const status = hub.userStatus(userId);
  if (status === 'offline') return 'offline';
  const social = await readSocial(auth, userId);
  return social.showOnline ? status : 'offline';
}

// Whether someone's settings let this player challenge them.
export function mayChallenge(theirs, { friend, played }) {
  if (theirs.challengesFrom === 'nobody') return false;
  if (theirs.challengesFrom === 'friends') return friend;
  return friend || played;
}

// The list on the setup screen, homepage and avatar menu: your friends and
// everyone you've played, their current username, whether they're online,
// and whether you could challenge them right now, plus the avatar they
// picked (auth/looks.js) so the list shows the face they chose. Friends
// come first.
// isFull(userId): whether they already have 3 games going (games/slots.js).
export async function peopleFor({ auth, archive, hub, book, userId, isFull = async () => false }) {
  const ctx = await auth.$context;
  const out = [];
  const played = await opponentsOf(archive, userId);
  const friends = new Map((await friendshipsFor(auth, userId)).filter((f) => f.relation === 'friends').map((f) => [f.otherId, f.at]));
  const everyone = [...played];
  for (const id of friends.keys()) {
    if (!played.some((p) => p.userId === id)) everyone.push({ userId: id, wins: 0, losses: 0, draws: 0, games: 0, lastPlayedAt: null });
  }
  for (const p of everyone) {
    const user = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: p.userId }] });
    if (!user?.username) continue; // account gone
    const status = await visibleStatus(auth, hub, p.userId);
    // One read for both their challenge settings and their look.
    const { data } = await readUserData(auth, p.userId);
    const theirs = data.social ?? { ...DEFAULT_SOCIAL };
    const { avatar } = publicIdentity(identityFrom(data));
    const blocked = theirs.blocked.includes(userId);
    const name = publicUser(user).username;
    const friend = friends.has(p.userId);
    out.push({
      username: name.toLowerCase(),
      name,
      avatar,
      friend,
      friendsSince: friend ? friends.get(p.userId) : null,
      wins: p.wins, losses: p.losses, draws: p.draws, games: p.games,
      lastPlayedAt: p.lastPlayedAt,
      status,
      // Shown as online but not challengeable looks the same to you as
      // "they have 3 games going" - nobody learns they've been blocked.
      canChallenge: status === 'online' && mayChallenge(theirs, { friend, played: p.games > 0 }) && !blocked && !book.cooling(userId, p.userId) && !(await isFull(p.userId)),
    });
  }
  return out.sort((a, b) => (b.friend - a.friend) || ((b.lastPlayedAt ?? 0) - (a.lastPlayedAt ?? 0)));
}

// Pending challenges and cooldowns.
export function createChallengeBook({ now = Date.now, onExpire = () => {} } = {}) {
  const pending = new Map(); // id -> challenge
  const cooldowns = new Map(); // `${from}>${to}` -> until
  const timers = new Map();

  const key = (from, to) => `${from}>${to}`;

  return {
    get: (id) => pending.get(id) ?? null,
    // Rematch requests don't count: they don't block challenging someone else.
    outgoing: (fromId) => [...pending.values()].find((c) => c.fromId === fromId && !c.rematchOf) ?? null,
    forRematch: (gameId) => [...pending.values()].find((c) => c.rematchOf === gameId) ?? null,
    incoming: (toId) => [...pending.values()].filter((c) => c.toId === toId),
    cooling: (fromId, toId) => (cooldowns.get(key(fromId, toId)) ?? 0) > now(),
    // rematchOf / rematchSeat: a rematch request sent as a challenge (routes.js
    // POST /games/:id/rematch) - the finished game, and the seat the
    // challenged player had in it.
    add({ fromId, fromName, fromIdentity = null, toId, toName, settings, rematchOf = null, rematchSeat = null }) {
      const c = { id: crypto.randomUUID(), fromId, fromName, fromIdentity, toId, toName, settings, rematchOf, rematchSeat, createdAt: now(), expiresAt: now() + CHALLENGE_TTL_MS };
      pending.set(c.id, c);
      const t = setTimeout(() => {
        if (!pending.has(c.id)) return;
        pending.delete(c.id);
        cooldowns.set(key(fromId, toId), now() + RECHALLENGE_COOLDOWN_MS);
        onExpire(c);
      }, CHALLENGE_TTL_MS);
      t.unref?.();
      timers.set(c.id, t);
      return c;
    },
    // Ends a challenge. cool: start the re-challenge cooldown (declined).
    remove(id, { cool = false } = {}) {
      const c = pending.get(id);
      if (!c) return null;
      pending.delete(id);
      clearTimeout(timers.get(id));
      timers.delete(id);
      if (cool) cooldowns.set(key(c.fromId, c.toId), now() + RECHALLENGE_COOLDOWN_MS);
      return c;
    },
    close() { for (const t of timers.values()) clearTimeout(t); timers.clear(); pending.clear(); },
  };
}

// What each side is told about a challenge.
export const challengeView = (c) => ({
  id: c.id,
  from: { username: c.fromName.toLowerCase(), name: c.fromName, ...publicIdentity(c.fromIdentity) },
  to: { username: c.toName.toLowerCase(), name: c.toName },
  settings: { mode: c.settings.mode, minutes: c.settings.minutes, overtimeMinutes: c.settings.overtimeMinutes, lexicon: c.settings.lexicon },
  expiresAt: c.expiresAt,
  rematch: !!c.rematchOf,
});
