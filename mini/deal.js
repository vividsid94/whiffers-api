// The day's game for Daily Starter: starting board, both racks, draw order,
// scores, how well Wally Jr. plays, and par. Made ahead of time on Sid's
// computer (scrabble-move-generator mini_boards_test.go) and read from
// boards.json, so everyone gets the same game. The file has the draw order
// in it, and this repo is public: anyone could look ahead. Make the repo
// private before adding a leaderboard.

import fs from 'fs';
import { getTodayDateKey } from '../games/daily.js';
import { premiumMap } from './rules.js';

const file = JSON.parse(fs.readFileSync(new URL('./boards.json', import.meta.url), 'utf8'));
const days = new Map(file.days.map((d) => [d.date, d]));

export const SIZE = file.size;
export const TILES = file.tiles;
export const PREMIUMS = file.premiums;
export const PREMIUM_MAP = premiumMap(file.premiums);

// The day's entry, or null: no board was made for it, or it hasn't started.
export function dealFor(date, today = getTodayDateKey()) {
  if (typeof date !== 'string' || date > today) return null;
  return days.get(date) ?? null;
}

export const startBoard = (deal) => deal.board.map((row) => [...row].map((c) => (c === '.' ? '' : c)));
