// Saved progress (ACCOUNTS_PLAN.md section 4): one JSON blob per signed-in
// player, so settings, streaks and Heads Will Roll follow you between
// devices.
//
// The table is declared as a Better Auth plugin schema, so the same
// migrations create it in Postgres and in the local PGlite database, and the
// same adapter reads and writes it in both.
//
// Shape (version 1):
//   settings: { theme: 'light'|'dark', soundMuted: boolean, look }   look: auth/looks.js
//   streak:   { win: number }
//   hwr:      { best: number, exhibits: { [id]: { at: ISO, seen: boolean } } }
//   unlocks:  { [id]: { at: ISO, seen: boolean } }   (auth/unlocks.js)
//   unlockCounts: { [key]: number }   counters for "do X N times" eggs
//   level:     number, the highest reached (auth/levels.js); never from a device
//   levelSeen: number, the last one announced to them
//   social:   { showOnline, allowChallenges, challengesFrom, requestsFrom, blocked: [userId] }
//             (direct challenges, mp/challenges.js) - changed only through
//             its own routes, never by a device's saved-progress sync

import { cleanLook, identityFrom } from './looks.js';
import { hasPlus } from './plan.js';

export const userDataPlugin = () => ({
  id: 'whiffers-user-data',
  schema: {
    userData: {
      fields: {
        userId: { type: 'string', required: true, unique: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
        data: { type: 'json', required: true },
        updatedAt: { type: 'date', required: true },
      },
    },
  },
});

export const MAX_DATA_BYTES = 64 * 1024;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

// Keeps only the fields we know, in the types we expect, so nothing else
// can be stored here.
export function cleanData(input) {
  const out = { v: 1 };
  if (!isObj(input)) return out;
  if (isObj(input.settings)) {
    const s = {};
    if (input.settings.theme === 'light' || input.settings.theme === 'dark') s.theme = input.settings.theme;
    if (typeof input.settings.soundMuted === 'boolean') s.soundMuted = input.settings.soundMuted;
    // Shape only here; mergeData checks it against the account's unlocks.
    if (isObj(input.settings.look)) s.look = cleanLook(input.settings.look, null);
    out.settings = s;
  }
  if (isObj(input.streak)) out.streak = { win: num(input.streak.win) };
  if (isObj(input.hwr)) {
    const exhibits = {};
    if (isObj(input.hwr.exhibits)) {
      for (const [id, e] of Object.entries(input.hwr.exhibits).slice(0, 2000)) {
        if (typeof id !== 'string' || id.length > 80 || !isObj(e)) continue;
        const at = typeof e.at === 'string' && !Number.isNaN(Date.parse(e.at)) ? e.at : new Date().toISOString();
        exhibits[id] = { at, seen: e.seen === true };
      }
    }
    out.hwr = { best: num(input.hwr.best), exhibits };
  }
  if (isObj(input.unlocks)) out.unlocks = cleanStamps(input.unlocks, 300);
  if (isObj(input.unlockCounts)) out.unlockCounts = cleanCounts(input.unlockCounts);
  if (num(input.level)) out.level = num(input.level);
  if (num(input.levelSeen)) out.levelSeen = num(input.levelSeen);
  if (isObj(input.social)) out.social = cleanSocial(input.social);
  return out;
}

// { [id]: { at, seen } } - ids are short slugs.
function cleanCounts(input) {
  const out = {};
  for (const [key, n] of Object.entries(input).slice(0, 30)) {
    if (/^[a-z0-9-]{1,40}$/.test(key)) out[key] = Math.min(num(n), 1e9);
  }
  return out;
}

function cleanStamps(input, max) {
  const out = {};
  for (const [id, e] of Object.entries(input).slice(0, max)) {
    if (!/^[a-z0-9-]{1,40}$/.test(id) || !isObj(e)) continue;
    const at = typeof e.at === 'string' && !Number.isNaN(Date.parse(e.at)) ? e.at : new Date().toISOString();
    out[id] = { at, seen: e.seen === true };
  }
  return out;
}

// Never loses one: every id from both, the earliest time, "seen" if either.
export function mergeStamps(a = {}, b = {}) {
  const out = { ...a };
  for (const [id, e] of Object.entries(b)) {
    const prev = out[id];
    out[id] = prev ? { at: prev.at < e.at ? prev.at : e.at, seen: prev.seen || e.seen } : e;
  }
  return out;
}

// challengesFrom: who may challenge you - 'all' (friends and people you've
//   played), 'friends', or 'nobody'. allowChallenges is the older on/off
//   switch, kept in step ('nobody' = off) for older clients.
// requestsFrom: who may send you friend requests - 'anyone', 'played'
//   (people you've played), or 'nobody'.
// allowWatching: whether your live games can be watched (games/watch.js).
export const CHALLENGES_FROM = ['all', 'friends', 'nobody'];
export const REQUESTS_FROM = ['anyone', 'played', 'nobody'];
export const DEFAULT_SOCIAL = { showOnline: true, allowChallenges: true, challengesFrom: 'all', requestsFrom: 'anyone', allowWatching: true, blocked: [] };

export function cleanSocial(input) {
  const s = isObj(input) ? input : {};
  const challengesFrom = CHALLENGES_FROM.includes(s.challengesFrom) ? s.challengesFrom : s.allowChallenges === false ? 'nobody' : 'all';
  return {
    showOnline: s.showOnline !== false,
    allowChallenges: challengesFrom !== 'nobody',
    challengesFrom,
    requestsFrom: REQUESTS_FROM.includes(s.requestsFrom) ? s.requestsFrom : 'anyone',
    allowWatching: s.allowWatching !== false,
    blocked: Array.isArray(s.blocked) ? [...new Set(s.blocked.filter((id) => typeof id === 'string' && id.length <= 100))].slice(0, 500) : [],
  };
}

// Combining what's stored with what a device sends. Settings and the streak
// take the device's latest value; Heads Will Roll never loses anything (the
// higher best score, every exhibit from both, earliest unlock time, "seen" if
// either has seen it) - so two devices can't wipe each other's progress.
export function mergeData(stored, incoming) {
  const a = cleanData(stored);
  const b = cleanData(incoming);
  const out = { v: 1 };
  // Social settings aren't part of a device's sync: keep what's stored.
  if (a.social) out.social = a.social;
  // Nor is the level, beyond having seen it.
  if (a.level) {
    out.level = a.level;
    const seen = Math.min(a.level, Math.max(a.levelSeen ?? 0, b.levelSeen ?? 0));
    if (seen) out.levelSeen = seen;
  }
  if (a.settings || b.settings) out.settings = { ...a.settings, ...b.settings };
  if (b.streak || a.streak) out.streak = b.streak ?? a.streak;
  if (a.hwr || b.hwr) {
    const exhibits = { ...(a.hwr?.exhibits ?? {}) };
    for (const [id, e] of Object.entries(b.hwr?.exhibits ?? {})) {
      const prev = exhibits[id];
      exhibits[id] = prev
        ? { at: prev.at < e.at ? prev.at : e.at, seen: prev.seen || e.seen }
        : e;
    }
    out.hwr = { best: Math.max(a.hwr?.best ?? 0, b.hwr?.best ?? 0), exhibits };
  }
  if (a.unlocks || b.unlocks) out.unlocks = mergeStamps(a.unlocks, b.unlocks);
  // Checked again against the merged unlocks.
  if (out.settings?.look) out.settings.look = cleanLook(out.settings.look, out.unlocks);
  // Counters only go up: the higher of the two (two devices can't add up).
  if (a.unlockCounts || b.unlockCounts) {
    out.unlockCounts = { ...a.unlockCounts };
    for (const [k, n] of Object.entries(b.unlockCounts ?? {})) out.unlockCounts[k] = Math.max(out.unlockCounts[k] ?? 0, n);
  }
  return out;
}

export async function readUserData(auth, userId) {
  const ctx = await auth.$context;
  const row = await ctx.adapter.findOne({ model: 'userData', where: [{ field: 'userId', value: userId }] });
  if (!row) return { data: { v: 1 }, updatedAt: null };
  const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  return { data: cleanData(data), updatedAt: row.updatedAt };
}

// Someone's avatar and title (auth/looks.js), for what others see - and
// whether they have Whiffers+ (the badge by their name; auth/plan.js).
export async function readIdentity(auth, userId) {
  if (!auth || !userId) return null;
  const ctx = await auth.$context;
  const [{ data }, user] = await Promise.all([
    readUserData(auth, userId),
    ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: userId }] }),
  ]);
  return { ...identityFrom(data), plus: hasPlus(user), level: data.level ?? null };
}

// Direct-challenge settings (mp/challenges.js).
export async function readSocial(auth, userId) {
  const { data } = await readUserData(auth, userId);
  return data.social ?? { ...DEFAULT_SOCIAL };
}

// Changes only the social part of the stored data.
export async function writeSocial(auth, userId, social) {
  const ctx = await auth.$context;
  const row = await ctx.adapter.findOne({ model: 'userData', where: [{ field: 'userId', value: userId }] });
  const stored = row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : { v: 1 };
  const data = { ...cleanData(stored), social: cleanSocial(social) };
  const updatedAt = new Date();
  if (row) await ctx.adapter.update({ model: 'userData', where: [{ field: 'userId', value: userId }], update: { data, updatedAt } });
  else await ctx.adapter.create({ model: 'userData', data: { userId, data, updatedAt } });
  return data.social;
}

// level: a new highest level (only the server passes one).
export async function writeUserData(auth, userId, incoming, { level = 0 } = {}) {
  const ctx = await auth.$context;
  const row = await ctx.adapter.findOne({ model: 'userData', where: [{ field: 'userId', value: userId }] });
  const stored = row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : {};
  const data = mergeData(stored, incoming);
  if (level > (data.level ?? 0)) data.level = level;
  const updatedAt = new Date();
  if (row) {
    await ctx.adapter.update({ model: 'userData', where: [{ field: 'userId', value: userId }], update: { data, updatedAt } });
  } else {
    await ctx.adapter.create({ model: 'userData', data: { userId, data, updatedAt } });
  }
  return { data, updatedAt };
}
