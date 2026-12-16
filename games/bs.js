// BS mode (whiffers/BS_PLAN.md): every play goes down face down with a
// claimed score, and the other player accepts it or calls BS before it
// flips.
//
//   - A bluff is a made-up word, or a claim above what the play is really
//     worth (claiming less only costs you, so it isn't a bluff).
//   - Accepted: the play stands at the claimed score, made-up words and all.
//   - Challenged, and it was a bluff: the tiles go back to the rack, 0
//     points (a scoreless turn).
//   - Challenged, and it was honest: it stands, and the challenger loses
//     their next turn.
//
// While a play is face down it lives on state.bs.pending, NOT on the board;
// its tiles stay on the player's rack (so tile conservation needs nothing
// new), and view.js shows the opponent only its squares and the claim. It's
// the opponent's turn while it's pending: their move is the decision.
//
// state.bs = { pending: null | {...}, last: null | {...} } - `last` is the
// most recent resolution, so the client can play the flip and the result.

import { validatePlacement } from '../rules/boardPlacement.js';
import { calculateScore } from '../rules/scoreFunctions.js';
import { PREMIUM_GRID } from '../rules/staticData.js';
import { rackHasTiles } from '../rules/rack.js';
import { getMainWord } from '../rules/mainWord.js';
import { getOpponent, pickBotMove, candidatesNeeded } from '../rules/opponents.js';
import {
  assertTurn, commitPlay, afterScorelessTurn, applyExchange, applyPass, MoveError,
} from './engine.js';
import { postGo, goRequest } from './go.js';
import {
  WALLY_BS, decideOnClaim, bluffChance, inflatedClaim, phonyVariants,
} from './bsBrain.js';

export const BS_DECISIONS = ['accept', 'challenge'];
// Claims are whole points; nothing on a board scores anywhere near this.
export const BS_MAX_CLAIM = 2000;

const isLetter = (cell) => typeof cell === 'string';
const clone = (value) => structuredClone(value);
const other = (player) => (player === 1 ? 2 : 1);

export function createBsState() {
  return { pending: null, last: null };
}

// A face-down play can't be left hanging: nobody plays, exchanges or passes
// until it's decided.
export function assertNoPending(state) {
  if (state.bs?.pending) throw new MoveError('invalid_move', 'Accept or challenge the face-down play first');
}

// Checks a play the way applyHumanPlay does (squares free, tiles on the
// rack, a legal shape) but lets made-up words through. Returns what the
// pending play needs.
function examinePlay(state, player, tiles, isValidWord) {
  if (!Array.isArray(tiles) || tiles.length < 1 || tiles.length > 7) {
    throw new MoveError('invalid_move', 'Place between 1 and 7 tiles');
  }
  const seen = new Set();
  for (const t of tiles) {
    const key = `${t.row},${t.col}`;
    if (seen.has(key)) throw new MoveError('invalid_move', 'Two tiles on one square');
    seen.add(key);
    if (state.board[t.row]?.[t.col] === undefined) throw new MoveError('invalid_move', 'Off the board');
    if (isLetter(state.board[t.row][t.col])) throw new MoveError('invalid_move', 'That square is taken');
  }
  if (!rackHasTiles(state.racks[player], tiles.map(t => (t.isBlank ? '?' : t.letter)))) {
    throw new MoveError('invalid_move', "Those tiles aren't on your rack");
  }
  const afterBoard = clone(state.board);
  const newBlanks = [];
  for (const t of tiles) {
    afterBoard[t.row][t.col] = t.letter;
    if (t.isBlank) newBlanks.push({ row: t.row, col: t.col });
  }
  const placement = validatePlacement(state.board, afterBoard);
  if (!placement.isValid) throw new MoveError('invalid_move', placement.reason);
  const realScore = calculateScore(state.board, afterBoard, PREMIUM_GRID, [...state.blankTiles, ...newBlanks]);
  return {
    tiles: tiles.map(({ row, col, letter, isBlank }) => ({ row, col, letter, isBlank: !!isBlank })),
    words: placement.words,
    mainWord: getMainWord(tiles, afterBoard),
    invalidWords: placement.words.filter(w => !isValidWord(w)),
    realScore,
  };
}

function parseClaim(claim) {
  if (!Number.isInteger(claim) || claim < 0 || claim > BS_MAX_CLAIM) {
    throw new MoveError('invalid_move', `Claim a whole number of points, 0-${BS_MAX_CLAIM}`);
  }
  return claim;
}

// `player` puts `tiles` down face down claiming `claim` points. Nothing is
// scored or drawn yet; it becomes the opponent's turn to decide.
export function applyBsPlay(state, player, tiles, claim, isValidWord) {
  assertTurn(state, player);
  assertNoPending(state);
  parseClaim(claim);
  const play = examinePlay(state, player, tiles, isValidWord);
  const next = clone(state);
  next.bs = {
    ...(next.bs ?? createBsState()),
    pending: {
      player,
      ...play,
      claim,
      bluff: play.invalidWords.length > 0 || claim > play.realScore,
    },
  };
  next.currentPlayer = other(player);
  return next;
}

// The opponent of the pending play's player decides it.
export function resolveBs(state, decider, decision) {
  assertTurn(state, decider);
  const pending = state.bs?.pending;
  if (!pending) throw new MoveError('invalid_move', 'There is no face-down play to decide');
  if (pending.player === decider) throw new MoveError('not_your_turn', "You can't decide your own play");
  if (!BS_DECISIONS.includes(decision)) throw new MoveError('invalid_move', 'Decide accept or challenge');

  const player = pending.player;
  const caught = decision === 'challenge' && pending.bluff;
  const lostTurn = decision === 'challenge' && !pending.bluff;
  const record = {
    claim: pending.claim,
    realScore: pending.realScore,
    bluff: pending.bluff,
    invalidWords: pending.invalidWords,
    decision,
    caught,
    lostTurn,
  };
  const base = clone(state);
  base.bs = { ...base.bs, pending: null };
  const last = { player, decider, tiles: pending.tiles, ...record };

  let next;
  if (caught) {
    // The tiles never left the rack; the turn is scoreless.
    base.history.push({
      player,
      type: 'pass',
      placed: [],
      words: [],
      score: 0,
      total: base.scores[player],
      rack: base.racks[player].join(''),
      bs: { ...record, tiles: pending.tiles },
    });
    base.currentPlayer = player; // afterScorelessTurn hands the turn on
    next = afterScorelessTurn(base, player);
  } else {
    // It stands at the claimed score. The real score is kept on the entry.
    base.currentPlayer = player;
    next = commitPlay(base, player, pending.tiles, pending.words, {
      score: pending.claim,
      extra: { bs: record },
    });
    if (lostTurn && !next.ended) {
      // The challenger's next turn is skipped: it's the player's turn again.
      // Not a scoreless turn - it doesn't count towards the six that end
      // the game.
      next.history.push({
        player: decider,
        type: 'pass',
        placed: [],
        words: [],
        score: 0,
        total: next.scores[decider],
        rack: next.racks[decider].join(''),
        bs: { lostTurn: true },
      });
      next.currentPlayer = player;
    }
  }
  next.bs = { ...(next.bs ?? createBsState()), pending: null, last };
  return next;
}

// ---- Wally in BS (step 2's simple Wally; step 3 gives him a real brain) ----

// How likely Wally is to call BS on a claim: rarely on small claims, more
// often the bigger they get, never certain. `random` is injectable for tests.
// Wally's turn in BS (games/bsBrain.js does the thinking). `deps` is
// { isValidWord, wordsOfLength } for the game's lexicon. `player` is his
// seat (2 against a human; either in self-play).
//
// First his decision on your face-down play, if there is one; then (if it's
// still his turn) his own play: Go's pick, like Classic, put down face down
// - honestly, or now and then inflated, or a made-up word when his real
// options are poor.
export async function runBsBotTurn(state, deps, random = Math.random, { player = 2, dials = WALLY_BS } = {}) {
  let next = state;
  if (next.bs?.pending && next.bs.pending.player === other(player)) {
    next = resolveBs(next, player, decideOnClaim(next, player, deps, dials, random).decision);
  }
  if (next.ended || next.currentPlayer !== player) return next;

  const opponent = getOpponent(next.opponentId);
  const data = await postGo('/generate-moves', { ...goRequest(next, player), topN: Math.max(20, candidatesNeeded(opponent)) });
  const candidates = (data.moves || []).filter(m => m.isExchange || m.tiles?.length > 0);
  if (candidates.length === 0) return applyPass(next, player);
  const preferred = pickBotMove(opponent, candidates);
  const ordered = [preferred, ...candidates.filter(c => c !== preferred)];

  if (random() < bluffChance(next, player, dials)) {
    const bluffed = tryBluff(next, player, preferred, candidates, deps, dials, random);
    if (bluffed) return bluffed;
  }
  // One bad candidate (Go and the rules disagreeing) shouldn't stall him.
  for (const move of ordered) {
    try {
      return applyBotBsMove(next, move, deps.isValidWord, player);
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      console.error('BS bot candidate rejected:', err.reason);
    }
  }
  return applyPass(next, player);
}

const newTilesOf = (move) => (move.tiles || []).filter(t => t.isNew).map(t => ({
  row: t.row, col: t.col, letter: String(t.letter).toUpperCase(), isBlank: !!t.isBlank,
}));

// A bluff, or null if none is worth it this turn.
function tryBluff(state, player, preferred, candidates, deps, dials, random) {
  const plays = candidates.filter(c => !c.isExchange).map(newTilesOf).filter(t => t.length > 0);
  const real = (tiles) => {
    try { return examinePlay(state, player, tiles, deps.isValidWord); } catch { return null; }
  };
  const best = preferred.isExchange ? null : real(newTilesOf(preferred));
  const bestScore = best ? best.realScore : 0;

  // Poor real options: a made-up word that scores more.
  if (bestScore < dials.phonyBelow) {
    let phony = null;
    for (const tiles of plays.slice(0, 12)) {
      for (const variant of phonyVariants({ tiles }, state.racks[player])) {
        const play = real(variant);
        if (play && play.invalidWords.length > 0 && play.realScore > (phony?.realScore ?? bestScore + 6)) phony = play;
      }
    }
    if (phony) return applyBsPlay(state, player, phony.tiles, phony.realScore, deps.isValidWord);
  }
  // Otherwise: his real play, claimed higher.
  if (best) {
    const claim = inflatedClaim(state, player, best.tiles, best.realScore, deps, dials, random);
    if (claim !== null) return applyBsPlay(state, player, best.tiles, claim, deps.isValidWord);
  }
  return null;
}

// A Go move put down face down, honestly: the claim is the real score.
// Exchanges and passes are as in Classic.
export function applyBotBsMove(state, move, isValidWord, player = 2) {
  if (!move) return applyPass(state, player);
  if (move.isExchange) {
    try {
      return applyExchange(state, player, move.tiles.map(t => t.letter));
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      return applyPass(state, player);
    }
  }
  const tiles = newTilesOf(move);
  if (tiles.length === 0) return applyPass(state, player);
  const play = examinePlay(state, player, tiles, isValidWord);
  return applyBsPlay(state, player, tiles, play.realScore, isValidWord);
}
