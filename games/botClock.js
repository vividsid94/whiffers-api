// Your clock in a game against a bot, kept by the server (it used to run
// only in the browser, which is why a closed tab needed the 60-minute
// sweep). Same rules and the same pure functions as multiplayer
// (mp/clock.js): your time is charged from when your turn started until
// your move arrives; it may go below zero by the overtime you picked (0-3
// minutes), each started minute over costs 10 points at the end, and going
// past the overtime loses on time - whether or not a tab is open.
//
// The bot has a clock too, charged the same way, but only to show how long it
// has thought: it stops at zero, and never costs the bot points or the game
// (a slow server would hand you the win). Your turn starts the moment its
// move is saved.
//
// state.clock = mp/clock.js's { initialMs, overtimeMs, remaining: { 1, 2 },
// turnStartedAt }. Every game has one; the odd game
// from before it (no clock) is only deleted by the 14-day cleanup (repo.js).

import { createClock, chargeMove, timeLeft, isFlagged, overtimePenalty } from '../mp/clock.js';
import { determineWinner } from '../rules/gameEnd.js';

export const DEFAULT_MINUTES = 20;
export const DEFAULT_OVERTIME_MINUTES = 1;

// { minutes, overtimeMinutes } from a create request, with defaults.
export function parseClockSettings(body) {
  const minutes = body?.minutes ?? DEFAULT_MINUTES;
  const overtimeMinutes = body?.overtimeMinutes ?? DEFAULT_OVERTIME_MINUTES;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) return null;
  if (!Number.isInteger(overtimeMinutes) || overtimeMinutes < 0 || overtimeMinutes > 3) return null;
  return { minutes, overtimeMinutes };
}

export const newBotClock = (settings, now) => createClock(settings, now);

// Your time left right now, in ms (negative = in overtime).
export const yourTimeLeft = (state, now) => timeLeft(state.clock, 1, state.currentPlayer, now);

// Have you run out completely (past any overtime) on your turn?
export function isOutOfTime(state, now) {
  return !!state.clock && !state.ended && state.currentPlayer === 1
    && state.clock.turnStartedAt != null && isFlagged(state.clock, 1, 1, now);
}

// Overtime penalty off your final score. A resignation or timeout already
// decided the winner; otherwise the penalty can change it.
function withPenalty(state) {
  const pen = overtimePenalty(state.clock.remaining[1]);
  if (!pen || !state.final) return state;
  const final = { ...state.final, player1Score: state.final.player1Score - pen, overtimePenalty: { 1: pen, 2: 0 } };
  if (!['resigned', 'abandoned', 'drawbackLoss', 'timeout'].includes(state.endReason)) {
    final.winner = determineWinner({ finalPlayer1Score: final.player1Score, finalPlayer2Score: final.player2Score });
  }
  return { ...state, final };
}

function chargeBot(clock, now) {
  const charged = clock.turnStartedAt == null ? clock : chargeMove(clock, 2, now);
  return { ...charged, remaining: { ...charged.remaining, 2: Math.max(0, charged.remaining[2]) }, turnStartedAt: now };
}

// The bot's time left right now, in ms (never below zero).
export const botTimeLeft = (state, now) => Math.max(0, timeLeft(state.clock, 2, state.ended ? null : state.currentPlayer, now));

// The clock after a change from `before` to `after` is saved at `now`: if it
// was your turn, you're charged up to now; otherwise the bot is, and your turn
// starts now. Once the game is over the clock stops and any overtime
// penalty goes on the final score.
export function settleClock(before, after, now) {
  if (!after.clock || before.ended) return after;
  let clock = before.currentPlayer === 1
    ? chargeMove(after.clock, 1, now)
    : chargeBot(after.clock, now);
  if (after.ended) {
    clock = { ...clock, turnStartedAt: null };
    return withPenalty({ ...after, clock });
  }
  return { ...after, clock };
}

// You ran out of time: the game ends now and the bot wins. Scores stand as
// they are, less the overtime penalty. The clock stops where you ran out
// (all of your overtime used), not where the sweep noticed, so being caught
// a few seconds late doesn't cost an extra minute's penalty.
export function endOnTime(state, now) {
  const charged = chargeMove(state.clock, 1, now);
  const remaining = { ...charged.remaining, 1: Math.max(charged.remaining[1], -state.clock.overtimeMs) };
  const clock = { ...charged, remaining, turnStartedAt: null };
  return withPenalty({
    ...state,
    clock,
    ended: true,
    endReason: 'timeout',
    final: { player1Score: state.scores[1], player2Score: state.scores[2], winner: 'bot', timedOut: 1 },
  });
}

// What the browser is sent: both times as of `now`, and whether yours is
// running, so it can count down smoothly from the server's reading.
export function botClockView(state, now) {
  return {
    player1Ms: yourTimeLeft(state, now),
    player2Ms: botTimeLeft(state, now),
    initialMs: state.clock.initialMs,
    overtimeMs: state.clock.overtimeMs,
    running: !state.ended && state.currentPlayer === 1 && state.clock.turnStartedAt != null,
    serverNow: now,
  };
}
