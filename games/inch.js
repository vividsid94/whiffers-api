// Inch, run on the server (it used to be fully in the browser - the
// frontend's inchFunctions.js has the same rules), against Wally or a friend
// (mp/game.js). Both sides are scored the
// same way: not by points, but by how close the move's equity rank lands to
// the 15th-best play in the position (equity = points + leave, Go's
// totalValue). Rank 15 exactly scores 50; better than 15th scores nothing
// (too good doesn't count); worse loses 2 a rank down to 0 at rank 40. Ties
// favour the player who made them. A pass scores 0.
//
// Your move is checked as usual first (so a bad word is refused without
// asking Go), then ranked among Go's top 40 for your rack before it lands.
// Wally picks a random rank around 18th (a little past the target, so he
// scores most turns but not all) and is scored by the same rule.

import { applyHumanPlay, applyExchange, applyBotMove, applyPass, MoveError } from './engine.js';
import { postGo, goRequest } from './go.js';

export const INCH_TARGET_RANK = 15;
export const INCH_MAX_SCORE = 50;
export const INCH_TAPER_STEP = 2;
// Deep enough that the taper reaches 0 (50 - (40-15)*2 = 0): nothing past
// it could score anyway.
const INCH_CANDIDATE_TOP_N = 40;
const EQUITY_TIE_EPSILON = 1e-6;
const INCH_BOT_TARGET_RANK = 18;
const INCH_BOT_SPREAD = 16; // uniform window: target ± spread/2

export function computeInchScore(rank) {
  if (rank == null || rank < INCH_TARGET_RANK) return 0;
  if (rank === INCH_TARGET_RANK) return INCH_MAX_SCORE;
  return Math.max(INCH_MAX_SCORE - (rank - INCH_TARGET_RANK) * INCH_TAPER_STEP, 0);
}

// Competition ranking: a tied group shares the best rank in it. null if the
// move isn't among the candidates (past 40th).
export function computeInchRank(candidates, played) {
  if (!played) return null;
  return candidates.filter((c) => c.totalValue > played.totalValue + EQUITY_TIE_EPSILON).length + 1;
}

// A blank played as E is a different play from a real E on the same square
// (it keeps a different rack, so Go ranks it differently): the '?' keeps
// them apart. Same idea as the frontend's placedTilesSignature withBlanks.
const placedSignature = (tiles) => tiles.map((t) => `${t.row},${t.col},${String(t.letter).toUpperCase()}${t.isBlank ? '?' : ''}`).sort().join('|');
const lettersSignature = (letters) => letters.map((l) => String(l).toUpperCase()).sort().join('');

// Go's top 40 for `player`'s rack in this position, best first.
async function candidatesFor(state, player) {
  const data = await postGo('/generate-moves', { ...goRequest(state, player), topN: INCH_CANDIDATE_TOP_N });
  return (data.moves || []).filter((m) => m.isExchange || m.tiles?.length > 0);
}

// The rank and score of a play (tiles placed) or exchange (letters).
export function rankPlay(candidates, tiles) {
  const sig = placedSignature(tiles);
  const played = candidates.find((c) => !c.isExchange && placedSignature((c.tiles || []).filter((t) => t.isNew)) === sig);
  return computeInchRank(candidates, played);
}
function rankExchange(candidates, letters) {
  const sig = lettersSignature(letters);
  const played = candidates.find((c) => c.isExchange && lettersSignature((c.tiles || []).map((t) => t.letter)) === sig);
  return computeInchRank(candidates, played);
}

// A person's play, scored by its rank. Throws MoveError for an illegal play
// (before asking Go), BotUnavailableError if Go can't rank it. seat: 1, or
// either one in a friend game (mp/game.js).
export async function applyHumanInchPlay(state, tiles, isValidWord, seat = 1) {
  applyHumanPlay(state, tiles, isValidWord, { player: seat }); // refuses a bad play without a Go round trip
  const rank = rankPlay(await candidatesFor(state, seat), tiles);
  return applyHumanPlay(state, tiles, isValidWord, { player: seat, score: computeInchScore(rank), extra: { inchRank: rank } });
}

export async function applyHumanInchExchange(state, letters, seat = 1) {
  applyExchange(state, seat, letters); // same: refuse first
  const rank = rankExchange(await candidatesFor(state, seat), letters);
  return applyExchange(state, seat, letters, { score: computeInchScore(rank), extra: { inchRank: rank } });
}

// Wally's turn: a random target rank around 18th, scored by the same rule.
// If Go's move doesn't fit the engine's board, the next one down is tried.
export async function runInchBotTurn(state, random = Math.random) {
  const candidates = await candidatesFor(state, 2);
  if (!candidates.length) return applyPass(state, 2);
  const target = Math.min(Math.max(Math.round(INCH_BOT_TARGET_RANK + (random() - 0.5) * INCH_BOT_SPREAD), 1), candidates.length);
  const order = [...candidates.slice(target - 1), ...candidates.slice(0, target - 1).reverse()];
  for (const move of order) {
    const rank = computeInchRank(candidates, move);
    const opts = { score: computeInchScore(rank), extra: { inchRank: rank } };
    try {
      return move.isExchange
        ? applyExchange(state, 2, move.tiles.map((t) => t.letter), opts)
        : applyBotMove(state, move, opts);
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      console.error('Inch bot candidate rejected by engine:', err.reason);
    }
  }
  return applyPass(state, 2);
}
