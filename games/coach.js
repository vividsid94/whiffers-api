// Coach (whiffers/COACH_PLAN.md, "Mulligans"): a Classic game against a bot
// with Wally watching. Your move is checked before the bot replies (Go
// /coach-grade: win chance lost against the best move, or the endgame solver
// once the bag is empty). If it's a mistake for the bot you picked he stops
// you: use one of your mulligans to take it back, with a hint, or let it
// stand. What the better move was only comes out once the game is over.
// Everything he says is in coachTalk.js.
//
// Your clock stops while he checks: you're charged up to when the move
// arrived (routes.js humanMove), and it starts again once he's spoken.
// Nothing about that wait is saved, so a closed tab or a restart can't leave
// the clock stopped. If the check can't be had (generator down or busy), the
// move simply stands.
//
// With no mulligans left there's nothing to offer, so the bot answers at once
// and the check runs behind the game (gradeLater), for the recap.
//
// state.coach = { on: true, mulligans, turn, stop, tries }
//   turn: the turn (history length) stop and tries belong to.
//   stop: { key, move, verdict, line } - the move he stopped, until you decide.
//   tries: the verdicts on moves you took back this turn, in order.
// history[i].coach = { win, mistake, ...verdict, tries } - server only until
// the game ends (view.js).

import { postGo, goRequest } from './go.js';
import { reasonFor, stopLine, hintsFor, endLine, recapLine } from './coachTalk.js';

// Longer than Go's own queue wait plus its time cap (coach_grade.go).
const GRADE_TIMEOUT_MS = 20_000;

// Mulligans a game. A guess: see how often people run out.
export const MULLIGANS = 3;
// The win chance (points of 100) each bot lets you lose before he stops you.
// Kevin's: 5 around 1800. The gentler ones are ours.
const MISTAKE_OVER = { beginner: 20, intermediate: 12, diana: 8, allstar: 6, wally: 5, winny: 5 };
const mistakeOver = (opponentId) => MISTAKE_OVER[opponentId] ?? 5;
// Well behind, every move loses nearly every game, so win chance can't tell a
// good move from a bad one. There, points count too: this many are worth one
// point of win chance, about what they are early in a level game. They count
// in full when the best move wins 10% or less, and not at all from 25%.
const POINTS_PER_WIN = 2;
const behindWeight = (win) => Math.max(0, Math.min(1, (0.25 - win) / 0.15));
// Never a mistake within this many points (score + leave) of the best.
const CLOSE_ENOUGH = 3;

export const newCoach = () => ({ on: true, mulligans: MULLIGANS, turn: null, stop: null, tries: [] });

const mulligansLeft = (coach) => coach.mulligans ?? MULLIGANS;
const thisTurn = (state) => (state.coach?.turn === state.history.length ? state.coach : { stop: null, tries: [] });
// The move he stopped this turn, waiting on you, or null.
export const stopOf = (state) => thisTurn(state).stop ?? null;

// Games whose move is being checked right now: their clock is stopped, so
// they don't run out of time meanwhile (abandoned.js, routes.js).
const thinking = new Set();
export const isCoachThinking = (gameId) => thinking.has(gameId);

export const moveKey = (move) => (move.tiles
  ? move.tiles.map((t) => `${t.row},${t.col}${t.letter}${t.isBlank ? '?' : ''}`).sort().join(' ')
  : move.exchange ? `x${[...move.exchange].sort().join('')}` : 'pass');

// The same move sent twice (a lost connection) shares one check.
const inFlight = new Map();

// The verdict on `move` ({ tiles } | { exchange: letters } | {} for a pass)
// in the position before it, or null if it can't be had.
export async function gradeMove(gameId, state, move, { stopsClock = true } = {}) {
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
      stopBelow: mistakeOver(state.opponentId) / 100,
    }, { timeoutMs: GRADE_TIMEOUT_MS }).finally(() => { inFlight.delete(key); if (stopsClock) thinking.delete(gameId); });
    inFlight.set(key, grading);
    if (stopsClock) thinking.add(gameId);
  }
  try {
    return toVerdict(await grading, state.opponentId);
  } catch (err) {
    console.error(`Game ${gameId}: no coach grade -`, err.message);
    return null;
  }
}

const round = (v, places = 1) => Math.round(v * 10 ** places) / 10 ** places;

// { win, mistake }, and for a mistake also { lost, yours, best, reason, end }.
export function toVerdict(g, opponentId) {
  const win = round(100 * g.played.win);
  const lost = Math.max(0, round(100 * g.lost));
  // How much worse yours is by the playouts, or by static score + leave.
  const behindBy = g.spreadLost ?? g.topStatic.equity - g.played.equity;
  const byPoints = g.endgame ? 0 : (behindWeight(g.best.win) * behindBy) / POINTS_PER_WIN;
  const close = !g.endgame && Math.abs(g.best.equity - g.played.equity) <= CLOSE_ENOUGH;
  if (g.early || g.lost <= 0 || close || Math.max(lost, byPoints) <= mistakeOver(opponentId)) return { win, mistake: false };
  const [yours, best] = [compactMove(g.played), compactMove(g.best)];
  const reason = reasonFor({ yours, best, why: g.why ?? null, endgame: g.endgame });
  return { win, mistake: true, lost: Math.max(lost, round(byPoints)), yours, best, reason, end: endLine({ yours, best, reason, lost }) };
}

export function compactMove({ move }) {
  const tiles = (move.tiles ?? []).map((t) => ({ row: t.row, col: t.col, letter: t.letter.toUpperCase(), isNew: !!t.isNew, isBlank: !!t.isBlank }));
  const leave = move.leave ?? '';
  if (move.isExchange) return { type: 'exchange', letters: tiles.map((t) => t.letter).join(''), leave, score: 0 };
  const placed = tiles.filter((t) => t.isNew).length;
  if (!placed) return { type: 'pass', leave, score: 0 };
  return { type: 'play', word: tiles.map((t) => t.letter).join(''), score: move.score, leave, isBingo: placed === 7, tiles };
}

// What to do with this move: { stop: state } if he stops you, or { verdict }
// (null if there's none) if it stands. verdict 'later' means it's still to
// come: call gradeLater once the move is saved.
export async function checkMove(gameId, state, move) {
  const { stop, tries } = thisTurn(state);
  const key = moveKey(move);
  // Letting it stand, or playing one you took back: that's your decision.
  const known = stop?.key === key ? stop.verdict : tries.find((t) => t.key === key)?.verdict;
  if (known) return { verdict: known };
  if (!mulligansLeft(state.coach)) return { verdict: 'later' };
  const verdict = await gradeMove(gameId, state, move);
  if (!verdict?.mistake) return { verdict };
  const turn = state.history.length;
  return {
    stop: { ...state, coach: { ...state.coach, turn, tries, stop: { key, move, verdict, line: stopLine({ ...verdict, turn }) } } },
  };
}

// Spend a mulligan on the move he stopped. Your rack and the board never
// changed, so this only counts it and opens the next hint.
export function useMulligan(state) {
  const stop = stopOf(state);
  if (!stop || !mulligansLeft(state.coach)) return null;
  const { tries } = thisTurn(state);
  return {
    ...state,
    coach: { ...state.coach, mulligans: mulligansLeft(state.coach) - 1, stop: null, tries: [...tries, { key: stop.key, verdict: stop.verdict }] },
  };
}

// The hint your mulligans have bought this turn. All of them lead to the same
// better move, the first one he had in mind.
export function hintNow(state) {
  const { stop, tries } = thisTurn(state);
  if (stop || !tries.length) return null;
  const hints = hintsFor({ ...tries[0].verdict, turn: state.history.length });
  return hints[Math.min(tries.length, hints.length) - 1];
}

// The verdict on the history entry of your move that was just made, with any
// moves you took back first.
export function recordVerdict(before, after, verdict) {
  const i = after.history.findIndex((h, at) => at >= before.history.length && h.player === 1);
  const tries = thisTurn(before).tries.map((t) => t.verdict);
  const history = i < 0 || (!verdict && !tries.length) ? after.history
    : after.history.map((h, at) => (at === i ? { ...h, coach: { ...verdict, ...(tries.length ? { tries } : {}) } } : h));
  return { ...after, history, coach: { ...after.coach, turn: null, stop: null, tries: [] } };
}

// Checks running behind the game: gameId -> Map(history index -> { verdict, promise }).
// In memory: a restart loses them, and those moves go without a verdict.
// One at a time per game, so a quick player doesn't crowd out people waiting.
const later = new Map();
// How long a finished game waits for the last of them.
const LAST_VERDICTS_MS = 6000;

export function gradeLater(gameId, state, move) {
  const mine = later.get(gameId) ?? new Map();
  later.set(gameId, mine);
  const entry = { verdict: null };
  const before = [...mine.values()].at(-1)?.promise;
  mine.set(state.history.length, entry);
  entry.promise = Promise.resolve(before).then(() => gradeMove(gameId, state, move, { stopsClock: false })).then((v) => { entry.verdict = v; entry.done = true; });
}

// Puts the ones that are ready into the state about to be saved.
export function addLateVerdicts(gameId, state) {
  const mine = later.get(gameId);
  if (!mine) return state;
  let { history } = state;
  for (const [i, entry] of mine) {
    if (!entry.done && !state.ended) continue;
    mine.delete(i);
    if (entry.verdict && history[i]) history = history.map((h, at) => (at === i ? { ...h, coach: { ...h.coach, ...entry.verdict } } : h));
  }
  if (!mine.size || state.ended) later.delete(gameId);
  return history === state.history ? state : { ...state, history };
}
// The same, waiting for the rest first: for when the game has just ended.
export async function allVerdicts(gameId, state) {
  const waiting = [...(later.get(gameId)?.values() ?? [])].map((e) => e.promise);
  if (waiting.length) {
    let timer;
    await Promise.race([Promise.all(waiting), new Promise((r) => { timer = setTimeout(r, LAST_VERDICTS_MS); })]);
    clearTimeout(timer);
  }
  return addLateVerdicts(gameId, state);
}

function recapOf(state) {
  const mistakes = [];
  for (const h of state.history) {
    if (h.player !== 1 || !h.coach) continue;
    const first = h.coach.tries?.[0] ?? (h.coach.mistake ? h.coach : null);
    if (first) mistakes.push({ kind: first.reason.kind, best: first.best, lost: first.lost, fixed: !h.coach.mistake });
  }
  return recapLine(mistakes, state.history.length);
}

// What the browser gets. During the game: how many mulligans, what he said,
// and any hint you've paid for - never the better move. Once it's over, his
// word on the game (the moves come with the history, view.js).
export function coachView(state) {
  if (!state.coach?.on) return undefined;
  const base = { mulligans: mulligansLeft(state.coach), of: MULLIGANS };
  if (state.ended) return { ...base, stop: null, hint: null, recap: recapOf(state) };
  const stop = stopOf(state);
  return { ...base, stop: stop ? { line: stop.line, move: stop.move } : null, hint: hintNow(state) };
}
