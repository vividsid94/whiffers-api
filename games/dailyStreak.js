// The daily streak: how many days in a row you've finished a daily - the
// regular Daily or Daily Starter, either one - on the day itself. Playing an
// old day from the calendar doesn't fill a gap.

import { dateKeyAt } from './daily.js';

// A game you were still playing at midnight counts for the day it's from.
const LATE_MS = 3 * 60 * 60 * 1000;

const dayBefore = (key) => new Date(Date.parse(`${key}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Finished on the day the game is from: { day, endedAt }.
export const onTime = ({ day, endedAt }) => dateKeyAt(endedAt) === day || dateKeyAt(endedAt - LATE_MS) === day;

// Giving up isn't finishing.
export const finishedDaily = (line) => !!line.dailyDate && !['resigned', 'abandoned'].includes(line.endReason);

// finished: [{ day, endedAt }]. Until you've played today, the streak up to
// yesterday still stands.
export function dailyStreak(finished, today) {
  const days = new Set(finished.filter(onTime).map((g) => g.day));
  let day = days.has(today) ? today : dayBefore(today);
  let streak = 0;
  while (days.has(day)) { streak++; day = dayBefore(day); }
  return streak;
}
