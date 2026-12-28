// Daily Starter's game: pure functions on a plain state, like games/engine.js
// is for normal games. You are player 1, Wally Jr. is 2. Anything the rules
// don't allow throws a MoveError; nothing is changed in place.

import { MoveError } from '../games/engine.js';
import { computeFinalScores } from '../rules/gameEnd.js';
import { alphabetizeRack, drawTiles, removeTilesByCount, rackHasTiles } from '../rules/rack.js';
import { PREMIUM_MAP, TILES, startBoard } from './deal.js';
import { layTiles, readPlay } from './rules.js';

export const LEXICON = 'NWL23';
// Two turns each without a play. Par's test games end the same way.
const SCORELESS_TURNS_TO_END = 4;
const MIN_BAG_TO_SWAP = 7;

const other = (player) => (player === 1 ? 2 : 1);
const tileOnRack = (t) => (t.isBlank ? '?' : t.letter);

export function newGame(deal) {
  return {
    v: 1,
    day: deal.date,
    par: deal.par,
    share: deal.share,
    board: startBoard(deal),
    racks: { 1: alphabetizeRack([...deal.rack]), 2: alphabetizeRack([...deal.botRack]) },
    bag: [...deal.bag],
    scores: { 1: deal.you, 2: deal.bot },
    turn: 1,
    scoreless: 0,
    history: [],
    ended: false,
    endReason: null,
    final: null,
    recap: null,
  };
}

function assertTurn(state, player) {
  if (state.ended) throw new MoveError('game_over', 'The game is over');
  if (state.turn !== player) throw new MoveError('not_your_turn', 'Not your turn');
}

// opts.isWord: checks the words (yours). Wally Jr.'s come from Go, which
// only finds real ones.
export function play(state, player, tiles, { isWord = null } = {}) {
  assertTurn(state, player);
  if (!rackHasTiles(state.racks[player], tiles.map(tileOnRack))) {
    throw new MoveError('invalid_move', "Those tiles aren't on your rack");
  }
  const read = readPlay(state.board, PREMIUM_MAP, tiles);
  if (read.error) throw new MoveError('invalid_move', read.error);
  const wrong = isWord ? read.words.filter((w) => !isWord(w.word)) : [];
  if (wrong.length > 0) {
    const names = [...new Set(wrong.map((w) => w.word))];
    throw new MoveError('invalid_move', `Invalid word${names.length > 1 ? 's' : ''}: ${names.join(', ')}`, {
      invalidWords: names,
      invalidWordCoords: wrong.flatMap((w) => w.squares),
    });
  }

  const next = structuredClone(state);
  const rack = removeTilesByCount(state.racks[player], tiles.map(tileOnRack));
  drawTiles(rack, next.bag, 7 - rack.length);
  next.board = layTiles(state.board, tiles);
  next.racks[player] = alphabetizeRack(rack);
  next.scores[player] += read.score;
  next.scoreless = 0;
  next.history.push({
    player,
    type: 'play',
    word: read.words[0].word,
    words: read.words.map((w) => w.word),
    tiles: tiles.map(({ row, col, letter, isBlank }) => ({ row, col, letter, isBlank: !!isBlank })),
    score: read.score,
    rack: state.racks[player].join(''),
  });
  if (rack.length === 0) return finish(next, 'wentOut');
  next.turn = other(player);
  return next;
}

export function swap(state, letters) {
  assertTurn(state, 1);
  if (state.bag.length < MIN_BAG_TO_SWAP) throw new MoveError('invalid_move', 'Not enough tiles left in the bag to swap');
  if (!rackHasTiles(state.racks[1], letters)) throw new MoveError('invalid_move', "Those tiles aren't on your rack");
  const next = structuredClone(state);
  const rack = removeTilesByCount(state.racks[1], letters);
  drawTiles(rack, next.bag, letters.length);
  next.bag.push(...letters);
  next.racks[1] = alphabetizeRack(rack);
  return scorelessTurn(next, { player: 1, type: 'swap', count: letters.length, score: 0, rack: state.racks[1].join('') });
}

export function pass(state, player) {
  assertTurn(state, player);
  return scorelessTurn(structuredClone(state), { player, type: 'pass', score: 0, rack: state.racks[player].join('') });
}

function scorelessTurn(next, entry) {
  next.history.push(entry);
  next.scoreless += 1;
  if (next.scoreless >= SCORELESS_TURNS_TO_END) return finish(next, 'scoreless');
  next.turn = other(entry.player);
  return next;
}

// Giving up is a loss, whatever the score.
export function resign(state) {
  if (state.ended) throw new MoveError('game_over', 'The game is over');
  const next = structuredClone(state);
  return end(next, 'resigned', next.scores[1], next.scores[2], false);
}

function finish(next, reason) {
  const { finalPlayer1Score: you, finalPlayer2Score: bot } = computeFinalScores({
    player1points: next.scores[1], player2points: next.scores[2], player1Rack: next.racks[1], player2Rack: next.racks[2],
  });
  return end(next, reason, you, bot, you > bot);
}

function end(next, reason, you, bot, won) {
  next.ended = true;
  next.endReason = reason;
  next.final = { you, bot, margin: you - bot, won };
  return next;
}

// Every tile exactly once, checked before each save.
export function assertAllTiles(state) {
  const onBoard = state.board.flat().filter(Boolean).map((c) => (c >= 'a' ? '?' : c));
  const have = [...onBoard, ...state.racks[1], ...state.racks[2], ...state.bag].sort().join('');
  if (have !== [...TILES].sort().join('')) throw new Error(`Daily Starter tiles don't add up: ${have}`);
}

// What the browser gets. Wally Jr.'s rack and the order of the bag stay here;
// the tiles you can't see go out as one sorted list.
export function toView(row, state) {
  return {
    gameId: row.id,
    version: row.version,
    day: state.day,
    par: state.par,
    lexicon: LEXICON,
    board: state.board,
    rack: state.racks[1],
    scores: { you: state.scores[1], bot: state.scores[2] },
    yourTurn: !state.ended && state.turn === 1,
    botPending: !state.ended && state.turn === 2,
    bagCount: state.bag.length,
    canSwap: state.bag.length >= MIN_BAG_TO_SWAP,
    unseen: alphabetizeRack([...state.bag, ...state.racks[2]]),
    history: state.history.map((h) => {
      if (h.player === 1 || state.ended) return h;
      const { rack, ...shown } = h;
      return shown;
    }),
    ended: state.ended,
    endReason: state.endReason,
    final: state.final,
    botRack: state.ended ? state.racks[2] : undefined,
    recap: state.ended ? state.recap : undefined,
    // Whether this is the game that counts for the day (signed in only;
    // null while it's going, or for a guest).
    counts: row.counts ?? null,
  };
}
