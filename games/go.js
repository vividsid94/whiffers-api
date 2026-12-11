// Calls to the Go move generator for server-run games. A failure (down,
// slow, HTTP error) is a BotUnavailableError: the caller holds the game
// rather than guessing (bot.js, inch.js).

import { buildBoardForRequest, GO_SERVICE_URL, goHeaders } from '../rules/boardRequest.js';

const GO_TIMEOUT_MS = 12000;

export class BotUnavailableError extends Error {}

export async function postGo(path, body, { timeoutMs = GO_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetch(`${GO_SERVICE_URL}${path}`, {
      method: 'POST',
      headers: goHeaders(), // the internal key, should these calls ever be locked too
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new BotUnavailableError(`Go ${path} unreachable: ${err.message}`);
  }
  if (!response.ok) throw new BotUnavailableError(`Go ${path} HTTP ${response.status}`);
  return response.json();
}

// The position as Go wants it, for `player`'s rack.
export function goRequest(state, player = 2) {
  return {
    board: buildBoardForRequest(state.board, state.blankTiles),
    rack: state.racks[player].join(''),
    poolSize: state.bag.length,
    lexicon: state.lexicon,
  };
}
