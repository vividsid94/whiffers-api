// Player levels (whiffers/LEVELS_PLAN.md): worked out from saved games and
// unlocks, like the unlocks themselves (auth/unlocks.js), so past games
// count. The highest level reached is stored (userData.level), so changing
// these numbers never takes one away.

import { dateKeyAt } from '../games/daily.js';
import { finishedDaily, onTime } from '../games/dailyStreak.js';
import { ALL_UNLOCK_IDS } from './unlockCatalog.js';

// The site's popup repeats these (whiffers components/Account/LevelSheet.jsx).
const FINISH = 10;
const FINISHES_A_DAY = 3;
const UNLOCK = 40;
const STREAK_WEEK = 50;
// first: the first time ever; again: the first win over that bot each day.
const BOT_WINS = {
  beginner: { first: 25, again: 0 },
  novice: { first: 25, again: 0 },
  intermediate: { first: 75, again: 5 },
  diana: { first: 150, again: 25 },
  allstar: { first: 200, again: 30 },
  wally: { first: 300, again: 50 },
  winny: { first: 400, again: 60 },
  // BS only.
  vera: { first: 150, again: 25 },
  bea: { first: 150, again: 25 },
  ace: { first: 150, again: 25 },
};
// A game cut short (resigned, left, out of time) only counts for whoever
// won it, and only if it got going.
const CUT_SHORT = new Set(['resigned', 'abandoned', 'timeout']);
const MIN_MOVES = 10;

const counts = (l) => !l.offRecord && (!CUT_SHORT.has(l.endReason) || (l.result === 'win' && l.moves >= MIN_MOVES));

// Full weeks of daily streak, over every streak they've had.
function streakWeeks(finished) {
  const days = [...new Set(finished.filter(onTime).map((g) => g.day))].sort();
  let weeks = 0;
  let run = 0;
  let prev = null;
  for (const day of days) {
    const t = Date.parse(`${day}T12:00:00Z`);
    run = prev != null && t - prev === 24 * 60 * 60 * 1000 ? run + 1 : 1;
    if (run % 7 === 0) weeks += 1;
    prev = t;
  }
  return weeks;
}

// lines: saved game lines (archive.linesForUser), any order. unlocks: what
// the account has found. starters: their Daily Starters (mini/repo.js).
export function pointsFor({ lines = [], unlocks = {}, starters = [] }) {
  let points = UNLOCK * ALL_UNLOCK_IDS.filter((id) => unlocks[id]).length;
  const finishes = new Map(); // day -> games
  const beaten = new Set();
  const beatenOn = new Set(); // "day bot"
  for (const l of lines.filter(counts).sort((a, b) => a.endedAt - b.endedAt)) {
    const day = dateKeyAt(l.endedAt);
    const n = (finishes.get(day) ?? 0) + 1;
    finishes.set(day, n);
    if (n <= FINISHES_A_DAY) points += FINISH;

    const bot = l.opponent?.botId;
    const worth = BOT_WINS[bot];
    // With help (cheese, or a Coach game) it isn't your win.
    if (!worth || l.result !== 'win' || l.you?.cheese || l.coached) continue;
    if (!beaten.has(bot)) points += worth.first;
    else if (!beatenOn.has(`${day} ${bot}`)) points += worth.again;
    beaten.add(bot);
    beatenOn.add(`${day} ${bot}`);
  }
  const dailies = lines.filter(finishedDaily).map((l) => ({ day: l.dailyDate, endedAt: l.endedAt }));
  const played = starters.filter((g) => g.endReason !== 'resigned');
  return points + STREAK_WEEK * streakWeeks([...dailies, ...played]);
}

// Points still needed for the level after `level`.
export const pointsToNext = (points, level) => Math.max(0, 50 * level + 5 * level * (level + 1) - points);

// Level L to L+1 costs 50 + 10L.
export function levelAt(points) {
  let level = 1;
  for (let left = points - 60; left >= 0; left -= 50 + 10 * level) level += 1;
  return level;
}
