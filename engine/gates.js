// Who may use each gated feature - the server's copy of the browser's
// src/functions/gating.js GATES (`requires`). KEEP IN SYNC: changing a
// feature's level means changing it in both places (GATING_PLAN.md).
//   'guest'   - anyone
//   'account' - signed in
// (Whiffers+ later: a 'plus' level, checked against the user's plan.)

export const GATES = {
  endgamePuzzles: 'account',
  endgameSolver: 'account', // the game Viewer's endgame solver
  askWally: 'account', // also Ask Wilma
  analysis: 'account',
  sandbox: 'account',
  bringItToBoard: 'account', // word study's Bring It to the Board
};

// Does `user` (or null) meet the gate's level?
export function meetsGate(gate, user) {
  const level = GATES[gate];
  if (level === 'guest') return true;
  if (level === 'account') return !!user;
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
  'champ-moves': ['askWally'],
  'defense-sim': ['askWally'], // Ask Wilma (defense): every move in one call
  'game-top-moves': ['askWally'], // the Viewer's Ask Wally Auto: every turn of a game in one call
};
