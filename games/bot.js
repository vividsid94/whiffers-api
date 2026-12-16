// The bot's turn for a server-run game: ask the Go move generator, pick by
// the opponent's level, and apply it through the engine (which re-checks
// the move against the real rack and board). If Go can't be reached, this
// throws BotUnavailableError and the turn stays the bot's - it never turns
// a network problem into a pass (the original airplane-mode bug).

import { getOpponent, pickBotMove, candidatesNeeded } from '../rules/opponents.js';
import { applyBotMove, applyExchange, applyPass, MoveError } from './engine.js';
import { runDrawbackBotTurn, DrawbacksUnavailableError } from './drawbacks.js';
import { postGo, goRequest, BotUnavailableError } from './go.js';
import { runInchBotTurn } from './inch.js';
import { runBsBotTurn } from './bs.js';
import { bsDials } from './bsBrain.js';
import { isValidWord, wordsOfLength } from './dictionary.js';
import { applyWinnyMove } from '../film/run.js';
import { buildBoardForRequest } from '../rules/boardRequest.js';

export { BotUnavailableError };

// Winny sims her candidates and may run the endgame solver (capped at 10 s
// in Go), so she gets longer than a plain move request.
const WINNY_TIMEOUT_MS = 45_000;

// Same "big play" bar the frontend's Ease the Blow uses.
const EASE_BIG_PLAY_SCORE_THRESHOLD = 40;

// Tries `preferred` first, then the rest of the list, so one bad candidate
// (Go and the engine disagreeing about a square) can't stall the game.
function applyFirstLegal(state, preferred, candidates) {
  const order = [preferred, ...candidates.filter(c => c !== preferred)].filter(Boolean);
  for (const move of order) {
    try {
      return { state: applyBotMove(state, move), move };
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      console.error('Bot candidate rejected by engine:', err.reason);
    }
  }
  return { state: applyPass(state, 2), move: null };
}

// Returns { state, mood } with the bot's move applied.
export async function runBotTurn(state) {
  // Drawbacks: Wally plays the best move his drawback allows (drawbacks.js).
  if (state.mode === 'drawbacks') {
    try {
      return { state: await runDrawbackBotTurn(state), mood: state.opponentMood };
    } catch (err) {
      if (err instanceof DrawbacksUnavailableError) throw new BotUnavailableError(err.message);
      throw err;
    }
  }
  // Inch: Wally aims for a play around 15th-best, scored by its rank (inch.js).
  if (state.mode === 'inch') return { state: await runInchBotTurn(state), mood: state.opponentMood };
  // BS: Wally decides your face-down play, then plays his own face down (bs.js).
  if (state.mode === 'bs') return { state: await runBsBotTurn(state, {
    isValidWord: (w) => isValidWord(state.lexicon, w),
    wordsOfLength: (n) => wordsOfLength(state.lexicon, n),
  }, Math.random, { dials: bsDials(state.opponentId) }), mood: state.opponentMood };
  const opponent = getOpponent(state.opponentId);
  let next;
  let mood = state.opponentMood;

  if (opponent?.winny) {
    const res = await postGo('/winny-move', {
      board: buildBoardForRequest(state.board, state.blankTiles),
      rack: state.racks[2].join(''),
      unseen: [...state.bag, ...state.racks[1]].join(''),
      myScore: state.scores[2],
      opponentScore: state.scores[1],
      scorelessRun: state.scorelessRun,
      lexicon: state.lexicon,
    }, { timeoutMs: WINNY_TIMEOUT_MS });
    next = applyWinnyMove(state, 2, res.action, res.move, res.candidates ?? []);
  } else if (opponent?.persona) {
    const turn = await postGo('/bot-turn', {
      ...goRequest(state),
      persona: opponent.persona,
      myScore: state.scores[2],
      opponentScore: state.scores[1],
    });
    mood = turn.mood ?? mood;
    if (turn.action === 'pass' || !turn.move) {
      next = applyPass(state, 2);
    } else if (turn.action === 'exchange' || turn.move.isExchange) {
      try {
        next = applyExchange(state, 2, turn.move.tiles.map(t => t.letter));
      } catch (err) {
        if (!(err instanceof MoveError)) throw err;
        next = applyPass(state, 2);
      }
    } else {
      next = applyFirstLegal(state, turn.move, []).state;
    }
  } else {
    const data = await postGo('/generate-moves', { ...goRequest(state), topN: candidatesNeeded(opponent) });
    const candidates = (data.moves || []).filter(m => m.isExchange || m.tiles?.length > 0);
    next = candidates.length === 0
      ? applyPass(state, 2)
      : applyFirstLegal(state, pickBotMove(opponent, candidates), candidates).state;
  }

  next.opponentMood = mood;
  return { state: next, mood };
}

// What the client needs to stage the bot's move (sound, pause, bingo) -
// public info only: the move itself is on the board already.
export function summarizeBotMove(beforeState, afterState) {
  // BS: what Wally did (decided your play, put his own down) is all in the
  // snapshot's bs field; nothing of his face-down play may leak here.
  if (afterState.mode === 'bs') {
    const changed = afterState.history.length !== beforeState.history.length
      || JSON.stringify(afterState.bs) !== JSON.stringify(beforeState.bs);
    return changed ? { status: 'done', type: 'bs', mood: afterState.opponentMood } : null;
  }
  const entry = afterState.history[afterState.history.length - 1];
  if (!entry || entry.player !== 2 || afterState.history.length === beforeState.history.length) return null;
  return {
    status: 'done',
    type: entry.type,
    words: entry.words,
    score: entry.score,
    total: entry.total,
    placed: entry.placed,
    isBingo: !!entry.isBingo,
    easeWorthy: entry.type === 'play' && (entry.isBingo || entry.score >= EASE_BIG_PLAY_SCORE_THRESHOLD),
    exchangedCount: entry.type === 'exchange' ? entry.exchanged.length : undefined,
    mood: afterState.opponentMood,
  };
}
