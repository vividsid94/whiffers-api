// Wally's whole reply to a position where it's his turn: his move, then
// whatever the Drawbacks rules do after it, then your next turn set up.
// Used by /bot-turn (routes.js) and by the sweep that plays replies nobody
// asked for (abandoned.js - you moved, then closed the tab).

import { runBotTurn } from './bot.js';
import { prepareHumanTurn, afterDrawbackMove } from './drawbacks.js';

export async function botReply(state) {
  let next = (await runBotTurn(state)).state;
  next = await afterDrawbackMove(state, next);
  return prepareHumanTurn(next);
}
