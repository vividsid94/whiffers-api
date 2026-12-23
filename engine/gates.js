// Who may use each gated feature - the server's copy of the browser's
// src/functions/gating.js GATES (`requires`). KEEP IN SYNC: changing a
// feature's level means changing it in both places (GATING_PLAN.md).
//   'guest'   - anyone
//   'account' - signed in
//   'plus'    - Whiffers+ (auth/plan.js)

import { hasPlus } from '../auth/plan.js';

export const GATES = {
  endgamePuzzles: 'account',
  endgameSolver: 'account', // the game Viewer's endgame solver
  askWally: 'account',
  askWilma: 'account',
  analysis: 'account',
  sandbox: 'account',
  bringItToBoard: 'account', // word study's Bring It to the Board
  defense: 'plus', // "Defensive metrics": Analysis's Lane (lane-isolation)
};

// Does `user` (or null) meet the gate's level?
export function meetsGate(gate, user) {
  const level = GATES[gate];
  if (level === 'guest') return true;
  if (level === 'account') return !!user;
  if (level === 'plus') return hasPlus(user);
  return false; // unknown gate: closed
}

// The move generator's expensive calls, and which features may make each.
// A request says which feature it's for (?for=<gate>, else the first); it
// goes through if the user meets that gate. So opening a feature to guests
// in GATES opens its calls too, without opening the others that share them.
export const ENGINE_CALLS = {
  'bulk-move-gen': ['analysis'],
  'solve-endgame': ['endgamePuzzles', 'endgameSolver'],
  'solve-endgame-exact': ['endgamePuzzles', 'endgameSolver'],
  'solve-endgame-explain': ['endgamePuzzles', 'endgameSolver'],
  'endgame-run': ['endgamePuzzles'],
  'simulate-series': ['sandbox', 'bringItToBoard'],
  'champ-moves': ['askWilma'], // Ask Wilma
  'defense-sim': ['askWilma'], // Ask Wilma's defense column: every move in one call
  'game-top-moves': ['askWally'], // the Viewer's Ask Wally Auto: every turn of a game in one call
};

// Daily allowances (PAYMENTS_PLAN.md, decided 2026-12-17). A use is counted
// when the feature makes its `call` (one Ask Wilma, one new endgame puzzle,
// one Sandbox run); other calls the feature makes along the way aren't.
// `plus: null` = no limit. Whiffers+ caps are hidden fair-use ceilings.
// Games in another word list than NWL (CSW) get the free allowance even on
// Whiffers+ - our NWL licence doesn't cover selling CSW tools.
export const DAILY = {
  askWilma: { call: 'champ-moves', free: 5, plus: 200 },
  endgamePuzzles: { call: 'endgame-run', free: 5, plus: null },
  sandbox: { call: 'simulate-series', free: 5, plus: 50 },
  // Coach games (games/coach.js): counted when the game starts, by the games
  // routes rather than an engine call.
  coach: { call: null, free: 1, plus: 100 },
};

// Games per Sandbox run.
export const SANDBOX_GAMES = { free: 50, plus: 500 };

// Free or plus allowance for this request (a CSW game counts as free).
export function tierFor(user, body) {
  const lexicon = typeof body?.lexicon === 'string' ? body.lexicon.toUpperCase() : '';
  return hasPlus(user) && !lexicon.startsWith('CSW') ? 'plus' : 'free';
}
