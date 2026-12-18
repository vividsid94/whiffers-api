// "Cheese" games: a player who used help during a game - Word Lookup in a
// friend game; Word Lookup, Ask Wally, Ask Wilma or Analysis against a bot -
// has that game marked as cheese, with a 🧀 next to it on profiles (and on
// leaderboards, later). It's on the honour system: the browser says when
// help was opened. Stats are unchanged; the cheese is the shame.
//
// Kept in the engine state as cheese: { [seat]: true }, so it's saved,
// shown and archived along with everything else.
//
// Off the record games (state.offRecord) are still marked - quietly: the
// browser asks nothing and shows no cheese, but unlocks that need a game
// without help (auth/unlocks.js) still can't be earned with it.

// The state with `seat` marked as having cheesed. Only while the game is on.
export function markCheese(state, seat) {
  if (state.ended || state.cheese?.[seat]) return state;
  return { ...state, cheese: { ...(state.cheese ?? {}), [seat]: true } };
}

export const cheesed = (state, seat) => !!state?.cheese?.[seat];
