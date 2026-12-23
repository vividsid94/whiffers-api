// Coach (whiffers/COACH_PLAN.md): a Classic game against a bot with Wally
// beside you. When you submit a move the move generator grades it (Go
// /coach-grade: win chance lost against the best move, or the endgame solver
// once the bag is empty) before it's final. A move that's too weak for the
// level you picked is handed back once a turn, with hints; anything else
// stands, and its grade is stored with it in the game's history.
//
// Your clock stops while he thinks: you're charged up to when the move
// arrived (routes.js humanMove). Nothing about that wait is saved, so a
// closed tab or a restart can't leave the clock stopped. If the grade can't
// be had (generator down or busy), the move simply stands without one.
//
// state.coach = { on: true, retry: null | { turn, key, hints, coach } }
//   retry: the move handed back this turn (turn = history length).
//   retry.coach: its grade, kept on the server until the move is final.

import { postGo, goRequest } from './go.js';

// Longer than Go's own queue wait plus its time cap (coach_grade.go).
const GRADE_TIMEOUT_MS = 20_000;

// Win chance lost (in points of 100) up to which a move is...
const GRADE_LIMITS = [['best', 2], ['small', 5], ['medium', 10]];
// The most each bot's level lets through before a move is handed back.
// Kevin's: 5 around 1800. The gentler ones are ours.
const TAKE_BACK_OVER = { beginner: 20, intermediate: 12, diana: 8, allstar: 6, wally: 5, winny: 5 };
// Well behind, every move loses nearly every game, so win chance can't tell a
// good move from a bad one. There, points count too: this many are worth one
// point of win chance, about what they are early in a level game. They count
// in full when the best move wins 10% or less, and not at all from 25%.
const POINTS_PER_WIN = 2;
const behindWeight = (win) => Math.max(0, Math.min(1, (0.25 - win) / 0.15));
// Never handed back within this many points (score + leave) of the best.
const CLOSE_ENOUGH = 3;

export const newCoach = () => ({ on: true, retry: null });

// Games whose move is being graded right now: their clock is stopped, so
// they don't run out of time meanwhile (abandoned.js, routes.js).
const thinking = new Set();
export const isCoachThinking = (gameId) => thinking.has(gameId);

export const moveKey = (move) => (move.tiles
  ? move.tiles.map((t) => `${t.row},${t.col}${t.letter}${t.isBlank ? '?' : ''}`).sort().join(' ')
  : move.exchange ? `x${[...move.exchange].sort().join('')}` : 'pass');

// The same move sent twice (a lost connection) shares one grade.
const inFlight = new Map();

// The grade for `move` ({ tiles } | { exchange: letters } | {} for a pass)
// in the position before it, or null if it can't be had. words: what the
// move made, if it was a play.
export async function gradeMove(gameId, state, move, words = []) {
  const key = `${gameId}:${state.history.length}:${moveKey(move)}`;
  let grading = inFlight.get(key);
  if (!grading) {
    const { poolSize: _bag, ...position } = goRequest(state, 1);
    grading = postGo('/coach-grade', {
      ...position,
      unseen: [...state.bag, ...state.racks[2]].join(''),
      myScore: state.scores[1],
      opponentScore: state.scores[2],
      played: { tiles: move.tiles, exchange: move.exchange?.join('') },
    }, { timeoutMs: GRADE_TIMEOUT_MS }).finally(() => { inFlight.delete(key); thinking.delete(gameId); });
    inFlight.set(key, grading);
    thinking.add(gameId);
  }
  try {
    return toGrade(await grading, words);
  } catch (err) {
    console.error(`Game ${gameId}: no coach grade -`, err.message);
    return null;
  }
}

const round = (v, places = 1) => Math.round(v * 10 ** places) / 10 ** places;

export function toGrade(g, words = []) {
  const lost = round(100 * g.lost);
  const isBest = g.lost <= 0 && !(g.endgame && g.pointsLost > 0);
  // How much worse yours is by static score + leave, and by the playouts.
  const gap = g.topStatic.equity - g.played.equity;
  const behindBy = g.spreadLost ?? gap;
  const byPoints = g.endgame || isBest ? 0 : round((behindWeight(g.best.win) * behindBy) / POINTS_PER_WIN);
  const cost = Math.max(0, lost, byPoints);
  let grade = GRADE_LIMITS.find(([, max]) => cost <= max)?.[0] ?? 'large';
  if (g.endgame) {
    // The result's the same: how many points it cost.
    if (lost <= 0) grade = g.pointsLost <= 3 ? 'best' : g.pointsLost <= 12 ? 'small' : 'medium';
  } else if (grade === 'best' && g.best.win > 0.97) {
    // Won already, so nothing moves the win chance. A big miss still counts.
    if (gap >= 40) grade = 'medium';
    else if (gap >= 20) grade = 'small';
  }
  // Mind-blowing (Kevin's): the best move, and hard to see.
  let wowFor = null;
  if (isBest && grade === 'best' && !g.endgame) {
    // Scored less than the obvious play, but really does win more.
    const winsMore = round(100 * (g.played.win - g.topStatic.win)) >= 2;
    if (winsMore && g.topStatic.equity - g.played.equity >= 5) wowFor = 'quiet';
    else if (Math.max(0, ...words.map((w) => w.length)) >= 9) wowFor = 'word';
    else if (words.length >= 6) wowFor = 'overlaps';
    if (wowFor) grade = 'wow';
  }
  return {
    grade,
    isBest,
    wowFor,
    lost: Math.max(0, lost),
    cost, // what the grade and the take-back go by
    points: byPoints > lost ? Math.round(behindBy) : null, // set when points decided it
    win: round(100 * g.played.win),
    endgame: !!g.endgame,
    pointsLost: g.endgame ? g.pointsLost : null,
    equityLost: round(g.best.equity - g.played.equity),
    best: isBest ? null : compactMove(g.best),
  };
}

const newTiles = (move) => (move.tiles ?? []).filter((t) => t.isNew);
const fullWord = (move) => (move.tiles ?? []).map((t) => t.letter.toUpperCase()).join('');
const isPass = (m) => !m.isExchange && !newTiles(m).length;

function compactMove({ move }) {
  if (move.isExchange) return { type: 'exchange', letters: (move.tiles ?? []).map((t) => t.letter).join(''), keep: move.leave, score: 0 };
  if (isPass(move)) return { type: 'pass', score: 0 };
  return {
    type: 'play',
    word: fullWord(move),
    score: move.score,
    isBingo: newTiles(move).length === 7,
    tiles: move.tiles.map((t) => ({ row: t.row, col: t.col, letter: t.letter.toUpperCase(), isNew: !!t.isNew, isBlank: !!t.isBlank })),
  };
}

// Is this too weak to let through for the bot you picked?
export function shouldTakeBack(coach, opponentId) {
  if (!coach || coach.isBest) return false;
  if ((coach.cost ?? coach.lost) <= (TAKE_BACK_OVER[opponentId] ?? 5)) return false;
  return coach.endgame || Math.abs(coach.equityLost) > CLOSE_ENOUGH;
}

const EDGE_ROWS = { 0: 'along the top row', 14: 'along the bottom row' };
const EDGE_COLS = { 0: 'down the left edge', 14: 'down the right edge' };
const column = (c) => String.fromCharCode(65 + c);

// Your leave has to be at least this much worse (in points) to be blamed.
const LEAVE_MATTERS = 4;

// Three hints towards `best`, vague first. yours: the move handed back;
// leaveLost: how much better the best move's leave is than yours.
export function hintsFor(best, yours, leaveLost = 0) {
  if (best.type === 'pass') return ['Sometimes the best play is no play.'];
  if (best.type === 'exchange') {
    const keep = [...(best.keep ?? '')].map((l) => (l === '?' ? 'the blank' : l));
    return [
      'Is any of this worth playing?',
      'Trade some tiles in.',
      keep.length ? `Keep ${keep.join(', ')}.` : 'Trade all of them.',
    ];
  }
  const down = best.tiles.length > 1 && best.tiles[0].col === best.tiles[1].col;
  const placed = best.tiles.filter((t) => t.isNew);
  const first = best.tiles[0];
  const same = yours?.tiles && moveLetters(yours.tiles) === moveLetters(placed);
  const more = yours?.score != null ? best.score - yours.score : 0;
  const vague = best.isBingo ? (yours?.tiles?.length === 7 ? "There's a better bingo." : "There's a bingo in this rack.")
    : !yours ? `There's ${best.score} points here.`
    : !yours.tiles ? "There's a good play on the board."
    : same ? 'Right tiles, wrong place.'
    : leaveLost >= LEAVE_MATTERS && leaveLost > more ? 'Think about what you keep.'
    : more >= 8 ? `There's more than ${yours.score} here.`
    : `The best play uses ${placed.length} tile${placed.length === 1 ? '' : 's'}.`;
  const where = down
    ? `Look ${EDGE_COLS[first.col] ?? `down column ${column(first.col)}`}.`
    : `Look ${EDGE_ROWS[first.row] ?? `along row ${first.row + 1}`}.`;
  const spot = down ? `${column(first.col)}${first.row + 1}` : `${first.row + 1}${column(first.col)}`;
  return [vague, where, `It starts at ${spot}, with ${/^[AEFHILMNORSX]$/.test(first.letter) ? 'an' : 'a'} ${first.letter}.`];
}
const moveLetters = (tiles) => tiles.map((t) => (t.isBlank ? '?' : t.letter)).sort().join('');

// Hints before you've played anything: towards the top play by score +
// leave, so they're instant (no sim). After a take-back, that move's own.
export async function askForHints(state) {
  const retry = retryOf(state);
  if (retry) return retry.hints;
  const { moves } = await postGo('/generate-moves', { ...goRequest(state, 1), topN: 1 });
  const top = moves?.[0];
  return hintsFor(top ? compactMove({ move: top }) : { type: 'pass' }, null);
}

// The move handed back: the position is untouched, one take-back is used.
export function handBack(state, move, coach) {
  // Equity is points + leave, so what the points don't explain is the leave.
  // (Nothing's kept for later in an endgame.)
  const leaveLost = coach.endgame ? 0 : coach.equityLost - ((coach.best.score ?? 0) - (move.score ?? 0));
  return {
    ...state,
    coach: {
      ...state.coach,
      retry: { turn: state.history.length, key: moveKey(move), hints: hintsFor(coach.best, move, leaveLost), coach },
    },
  };
}

// The move handed back earlier this turn, or null.
export const retryOf = (state) => (state.coach?.retry?.turn === state.history.length ? state.coach.retry : null);

// The accepted move's grade on its history entry (none if it couldn't be graded).
export function recordGrade(before, after, coach) {
  const i = after.history.findIndex((h, at) => at >= before.history.length && h.player === 1);
  const history = i < 0 || !coach ? after.history
    : after.history.map((h, at) => (at === i ? { ...h, coach: { ...coach, ...(retryOf(before) ? { secondTry: true } : {}) } } : h));
  return { ...after, history, coach: { ...after.coach, retry: null } };
}

// What the browser gets: whether he's on, and the hints if your last move
// came back. Never the grade or the best move before your move is final.
export function coachView(state) {
  if (!state.coach?.on) return undefined;
  const retry = state.ended ? null : retryOf(state);
  return { retry: retry ? { hints: retry.hints } : null };
}
