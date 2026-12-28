// Daily Starter's two questions for the Go move generator: Wally Jr.'s play,
// and the best common word you could have played each turn.

import { MoveError } from '../games/engine.js';
import { postGo, BotUnavailableError } from '../games/go.js';
import { dealFor, startBoard, PREMIUMS, TILES } from './deal.js';
import { LEXICON, pass, play } from './game.js';
import { layTiles } from './rules.js';

const RECAP_TIMEOUT_MS = 4000;

const newTiles = (move) => (move.tiles ?? []).filter((t) => t.isNew)
  .map((t) => ({ row: t.row, col: t.col, letter: String(t.letter).toUpperCase(), isBlank: !!t.isBlank }));

// The seed is the day and his turn, the same as when par was worked out
// (miniBotSeed in mini_boards_test.go), so he's the same bot for everyone.
export async function botTurn(state) {
  const turn = state.history.filter((h) => h.player === 2).length;
  const { move } = await postGo('/mini-bot-turn', {
    board: state.board,
    premiumSquares: PREMIUMS,
    rack: state.racks[2].join(''),
    lexicon: LEXICON,
    share: state.share,
    seed: `starter:${state.day}:${turn}`,
  });
  if (!move) return pass(state, 2);
  try {
    return play(state, 2, newTiles(move));
  } catch (err) {
    if (err instanceof MoveError) throw new BotUnavailableError(`Wally Jr.'s play was refused: ${err.reason}`);
    throw err;
  }
}

// For each of your turns: the top-scoring common word, or null if there was
// none. The whole recap is null if Go can't be reached; it's tried again
// when the game is next opened.
export async function makeRecap(state) {
  const deal = dealFor(state.day, state.day);
  if (!deal) return null;
  let board = startBoard(deal);
  const asks = [];
  for (const h of state.history) {
    if (h.player === 1) asks.push(topWord(board, h.rack));
    if (h.type === 'play') board = layTiles(board, h.tiles);
  }
  try {
    return await Promise.all(asks);
  } catch (err) {
    if (err instanceof BotUnavailableError) return null;
    throw err;
  }
}

async function topWord(board, rack) {
  const { moves } = await postGo('/generate-moves', {
    board, rack, premiumSquares: PREMIUMS, lexicon: LEXICON, tileSet: TILES, commonWordsOnly: true, topN: 100000,
  }, { timeoutMs: RECAP_TIMEOUT_MS });
  // The list is ranked by more than the score, so look through all of it.
  const best = (moves ?? []).filter((m) => !m.isExchange).reduce((a, m) => (!a || m.score > a.score ? m : a), null);
  return best && { word: best.tiles.map((t) => t.letter).join('').toUpperCase(), score: best.score, tiles: newTiles(best) };
}
