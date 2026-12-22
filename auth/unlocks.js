// Unlocks & easter eggs (whiffers/EASTER_EGGS_PLAN.md): the ones the server
// can prove from saved games, saved progress, puzzle totals and friends.
// The browser-only ones (site eggs) arrive through the normal saved-progress
// sync (userData.unlocks) instead; the catalog with names and hints lives in
// the frontend (src/data/unlocks.js) - here only ids.
//
// Per game, featsForSeat() works out the one-game feats once, when the game's
// summary line is saved (archive.js lineForSeat), so a profile never has to
// re-read whole games. unlocksFromLines() then adds up the ones that span
// games (five wins over Diana, seven Dailies, every bot beaten...).

import { PREMIUM_GRID } from '../rules/staticData.js';

const TWS = 4;
const HIPPO_DRAWBACK = 3; // Hippopotomonstrosesquipedaliophobia (whiffers src/data/drawbacks.js)
// Rookie, Pro, All-Star, Diana, Wally (bot ids kept from the old names).
const LADDER = ['beginner', 'intermediate', 'allstar', 'diana', 'wally'];
// Rookie, or Novice from before it was retired.
const ROOKIE = new Set(['beginner', 'novice']);
const FINISHED = new Set(['wentOut', 'sixScoreless']);

// The one-game feats for `me` in a saved game record.
export function featsForSeat(record, me) {
  const state = record.state ?? {};
  const history = state.history ?? [];
  const final = state.final ?? {};
  const mine = history.filter((h) => h.player === me);
  const plays = mine.filter((h) => h.type === 'play');
  const myScore = me === 1 ? final.player1Score : final.player2Score;
  const winnerSeat = final.winner === 'player' ? 1 : final.winner === 'bot' ? 2 : null;
  const won = winnerSeat === me;
  const words = plays.flatMap((h) => (Array.isArray(h.words) ? h.words : [])).filter((w) => typeof w === 'string');
  const feats = [];

  if (myScore >= 600) feats.push('six-hundred');
  if (plays.filter((h) => h.isBingo).length >= 5) feats.push('bingo-machine');
  if (mine[0]?.type === 'play' && mine[0].isBingo) feats.push('opening-salvo');
  const last = history[history.length - 1];
  if (state.endReason === 'wentOut' && last?.player === me && last.isBingo) feats.push('out-in-style');
  if (plays.some((h) => (h.placed ?? []).filter((t) => PREMIUM_GRID[t.row]?.[t.col] === TWS).length >= 2)) feats.push('triple-triple');
  if (words.some((w) => w.length >= 10)) feats.push('big-fish');
  if (words.some((w) => w.toUpperCase().startsWith('WHIFF'))) feats.push('say-the-name');
  if (state.endReason === 'resigned' && last?.player === me && plays.length === 0) feats.push('white-flag');
  if (state.endReason === 'sixScoreless') feats.push('stalemate');
  const left = state.clock?.remaining?.[me];
  if (won && Number.isFinite(left) && left >= 0 && left < 10_000) feats.push('buzzer-beater');
  return feats;
}

// Every server-provable unlock: { [id]: ISO time first earned }.
//   lines   - the player's saved game lines (archive.linesForUser), any order
//   hwr     - saved Heads Will Roll progress (userData.hwr)
//   puzzles - puzzle totals (auth/puzzles.js)
//   friendsSince - when they first had an accepted friend (ISO), or null
export function unlocksFromLines(lines, { hwr = null, puzzles = null, friendsSince = null, now = new Date() } = {}) {
  const out = {};
  const earn = (id, at) => {
    const iso = typeof at === 'number' ? new Date(at).toISOString() : at;
    if (!out[id] || iso < out[id]) out[id] = iso;
  };
  const beaten = new Set();
  const drawbackWins = new Set();
  const dailies = new Set();
  let dianaWins = 0;
  let played = 0;

  for (const l of [...lines].sort((a, b) => a.endedAt - b.endedAt)) {
    const at = l.endedAt;
    const bot = l.opponent?.botId ?? null;
    const human = l.opponent?.kind === 'player' || l.opponent?.kind === 'guest';
    const win = l.result === 'win';
    const margin = (l.you?.score ?? 0) - (l.them?.score ?? 0);
    const cheese = !!l.you?.cheese;
    const helped = cheese || !!l.coached; // a Coach game isn't cheese, but it is help
    for (const f of l.feats ?? []) earn(f, at);

    if (win) earn('first-whiff', at);
    if (win && bot && LADDER.includes(bot)) {
      beaten.add(bot);
      if (LADDER.every((b) => beaten.has(b))) earn('climbing-the-ladder', at);
    }
    if (win && bot === 'wally' && !helped) earn('wally-slayer', at);
    // Beat a bot once: its portrait as an avatar (auth/looks.js).
    if (win && bot === 'beginner') earn('beat-rookie', at);
    if (win && bot === 'intermediate') earn('beat-pro', at);
    if (win && bot === 'allstar') earn('beat-allstar', at);
    if (win && bot === 'wally' && margin >= 150) earn('wallys-nightmare', at);
    if (win && bot === 'diana' && ++dianaWins >= 5) earn('dear-diana', at);
    if (win && (l.comeback ?? 0) >= 100) earn('comeback-kid', at);
    if (win && (l.comeback ?? 0) >= 150) earn('houdini', at);
    if (win && margin > 0 && margin <= 5) earn('photo-finish', at);
    if (l.result === 'draw' && l.endReason !== 'abandoned') earn('dead-heat', at);
    if (bot === 'wally' && FINISHED.has(l.endReason) && (l.them?.score ?? 999) < 300) earn('lockdown', at);
    if (ROOKIE.has(bot) && l.result === 'loss') earn('novice-mistake', at);
    if (ROOKIE.has(bot) && cheese) earn('training-wheels', at);
    if (bot === 'wally' && cheese && l.result === 'loss') earn('cheese-board', at);
    if (win && bot === 'wally' && l.bingos === 0) earn('minimalist', at);
    if (win && l.mode === 'drawbacks') {
      earn('twisted-rules', at);
      if (l.drawback != null) drawbackWins.add(l.drawback);
      if (drawbackWins.size >= 10) earn('drawback-collector', at);
      if (l.drawback === HIPPO_DRAWBACK) earn('hippo', at);
    }
    if (win && l.mode === 'inch') earn('inchworm', at);
    if (cheese) earn('say-cheese', at);
    if (l.dailyDate) {
      dailies.add(l.dailyDate);
      if (dailies.size >= 7) earn('daily-regular', at);
    }
    // Games-played milestones: any game that ended, except one abandoned.
    if (l.endReason !== 'abandoned') {
      played += 1;
      if (played >= 10) earn('ten-games', at);
      if (played >= 50) earn('fifty-games', at);
      if (played >= 200) earn('two-hundred-games', at);
      // Seasonal: the Snow board ambience (auth/looks.js).
      if (new Date(at).getUTCMonth() === 11) earn('snow-day', at);
    }
    if (human) earn('human-contact', at);
    if (human && win) earn('friendly-fire', at);
  }

  const today = now.toISOString();
  if ((hwr?.best ?? 0) >= 300) earn('heads-still-attached', today);
  const exhibits = Object.values(hwr?.exhibits ?? {});
  if (exhibits.length >= 25) earn('museum-curator', exhibits.map((e) => e.at).sort()[24] ?? today);
  if (puzzles) {
    const clean = Object.values(puzzles.equity ?? {}).reduce((n, t) => n + (t?.clean ?? 0), 0);
    if (clean >= 10) earn('clean-sweep', today);
    if ((puzzles.endgame?.solved ?? 0) >= 5) earn('endgame-grinder', today);
    if ((puzzles.equity?.hard?.clean ?? 0) >= 1) earn('hard-mode', today);
  }
  if (friendsSince) earn('best-buds', friendsSince);
  return out;
}
