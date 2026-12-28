// The dailies' leaderboards (whiffers/LEADERBOARD_PLAN.md), one for each game:
//   play     Daily Play. A day by winning margin, a week by points added up:
//            most people lose to Wally, so margins would leave them all on 0
//   starter  Daily Starter. A day by winning margin, a week's margins added
//            up, a loss counting as 0
// Only each player's first game of the day, finished on that day (days gone by
// can be played at any time) and not given up. Games where help was used are
// listed with a cheese (games/cheese.js; Daily Play only).

import { hasPlus } from '../auth/plan.js';
import { publicIdentity } from '../auth/looks.js';
import { readIdentity } from '../auth/userData.js';
import { publicUser } from '../auth/mount.js';
import { finishedDaily, onTime } from '../games/dailyStreak.js';
import { countedBetween } from './repo.js';

const SHOWN = 50;
const TOP = 3;
// A list is kept this long, so a busy homepage doesn't read it every time.
// A game finishing on this server drops the lists it's in straight away.
const KEEP_MS = 30 * 1000;
const MAX_KEPT = 200;

const DAY_MS = 24 * 60 * 60 * 1000;
export const addDays = (key, n) => new Date(Date.parse(`${key}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

// The Monday to Sunday a day is in.
export function weekOf(day) {
  const from = addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
  return { from, to: addDays(from, 6) };
}

const byDay = (a, b) => b.value - a.value || a.at - b.at;
const byWeek = (a, b) => b.value - a.value || b.days - a.days || a.at - b.at;

export const GAMES = ['play', 'starter'];

// Each player's first game of each day.
function firstOnly(games) {
  const first = new Map();
  for (const g of games) {
    const key = `${g.userId} ${g.day}`;
    if (!first.has(key) || g.endedAt < first.get(key).endedAt) first.set(key, g);
  }
  return [...first.values()];
}

// games: [{ userId, day, margin, endedAt, endReason, score?, cheese? }].
// Best first: [{ userId, value, days, at, cheese }]. cheese: how many of their
// games had help.
export function rank(games, { week = false, points = false } = {}) {
  const players = new Map();
  for (const g of games) {
    if (!finishedDaily({ dailyDate: g.day, endReason: g.endReason }) || !onTime(g)) continue;
    const p = players.get(g.userId) ?? { userId: g.userId, value: 0, days: 0, at: 0, cheese: 0 };
    p.value += !week ? g.margin : points ? g.score : Math.max(0, g.margin);
    if (g.cheese) p.cheese += 1;
    p.days += 1;
    p.at = Math.max(p.at, g.endedAt);
    players.set(g.userId, p);
  }
  return [...players.values()].sort(week ? byWeek : byDay);
}

// archive: where finished Daily Play games are (games/archive.js).
export function createLeaderboard(pool, { auth = null, archive = null, now = Date.now } = {}) {
  const kept = new Map(); // 'game from to' -> { game, from, to, until, list: Promise }

  // Accounts by id: only people with a username are listed.
  async function accounts(ids) {
    if (!auth || !ids.length) return new Map();
    const { adapter } = await auth.$context;
    const users = await adapter.findMany({ model: 'user', where: [{ field: 'id', operator: 'in', value: ids }], limit: ids.length });
    return new Map(users.filter((u) => u.username).map((u) => [u.id, u]));
  }

  async function read(game, from, to) {
    const games = game === 'starter' ? await countedBetween(pool, from, to) : firstOnly(await archive?.dailiesBetween(from, to) ?? []);
    const ranked = rank(games, { week: from !== to, points: game === 'play' });
    const users = await accounts(ranked.map((p) => p.userId));
    const list = ranked.filter((p) => users.has(p.userId)).map((p, i) => ({ ...p, place: i + 1, name: publicUser(users.get(p.userId)).username }));
    await Promise.all(list.slice(0, SHOWN).map(async (p) => {
      // Their avatar; without it the page shows their initial.
      const look = await readIdentity(auth, p.userId).catch(() => null);
      p.look = publicIdentity(look ?? { plus: hasPlus(users.get(p.userId)) });
    }));
    return { list, played: new Set(games.map((g) => g.userId)) };
  }

  function listFor(game, from, to) {
    const key = `${game} ${from} ${to}`;
    const have = kept.get(key);
    if (have && have.until > now()) return have.list;
    if (kept.size >= MAX_KEPT) kept.clear();
    const entry = { game, from, to, until: now() + KEEP_MS, list: read(game, from, to) };
    kept.set(key, entry);
    entry.list.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
    return entry.list;
  }

  const shown = ({ place, name, value, days, cheese, look }, week) => ({
    place, name, value, cheese, ...(week && { days }), avatar: look?.avatar ?? null, frame: look?.frame ?? null, crown: look?.crown === true, shimmer: look?.shimmer === true, plus: look?.plus === true,
  });

  // rows: the first `count`. you: your own row wherever it is, or null.
  // played: whether you've used up your game (it may not be listed).
  async function answer(game, from, to, userId, count) {
    const { list, played } = await listFor(game, from, to);
    const week = from !== to;
    const you = userId ? list.find((p) => p.userId === userId) : null;
    return {
      game, from, to, players: list.length, played: !!userId && played.has(userId),
      rows: list.slice(0, count).map((p) => shown(p, week)),
      you: you ? shown(you, week) : null,
    };
  }

  return {
    day: (game, day, userId) => answer(game, day, day, userId, SHOWN),
    week: (game, day, userId) => { const { from, to } = weekOf(day); return answer(game, from, to, userId, SHOWN); },
    // For the homepage: today's first three or, while hardly anyone has
    // played (and you haven't), yesterday's.
    async top(game, today, userId) {
      const now = await answer(game, today, today, userId, TOP);
      if (now.players >= TOP || now.you) return now;
      const before = await answer(game, addDays(today, -1), addDays(today, -1), userId, TOP);
      return before.players > now.players ? before : now;
    },
    // A game that counts was finished.
    changed(game, day) {
      for (const [key, { game: g, from, to }] of kept) if (g === game && from <= day && day <= to) kept.delete(key);
    },
  };
}
