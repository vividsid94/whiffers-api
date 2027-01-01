// The ONLY path from a stored game state to what the browser receives.
// Anything not copied here never leaves the server: the bag's order, the
// opponent's rack, and - until the game ends - what the opponent held or
// exchanged on each turn. Unseen tiles are sent as one sorted multiset (bag +
// opponent's rack together), which is public information in Scrabble anyway.
//
// Seats (MULTIPLAYER_PLAN.md): the snapshot is always from one seat's side
// (opts.seat, 1 by default - the human in a bot game). Everything is turned
// round so that "player 1" in the snapshot is the viewer and "player 2" their
// opponent - scores, turn, history, winner, Drawbacks - so the frontend's
// game screen (which always shows player 1 as "you") works for both people
// in a multiplayer game without knowing which seat it's in.

import { alphabetizeRack } from '../rules/rack.js';
import { botClockView } from './botClock.js';
import { seriesView } from './series.js';
import { coachView } from './coach.js';

// opts.seat: whose side to show (1 or 2). opts.now: when, for a bot game's
// clock (default: now).
export function toClientSnapshot(gameId, version, state, opts = {}) {
  const me = opts.seat === 2 ? 2 : 1;
  const opp = me === 1 ? 2 : 1;
  const view = (p) => (p === me ? 1 : 2); // a stored seat -> the viewer's numbering
  const reveal = state.ended;
  const shown = shownScores(state, me);
  return {
    gameId,
    version,
    seat: me,
    multiplayer: !!state.multiplayer,
    mode: state.mode,
    dailyDate: state.dailyDate,
    lexicon: state.lexicon,
    opponentId: state.opponentId,
    board: state.board,
    blankTiles: state.blankTiles,
    myRack: state.racks[me],
    scores: { player1: shown.mine, player2: shown.theirs },
    currentPlayer: view(state.currentPlayer),
    botPending: !state.multiplayer && !state.ended && state.currentPlayer === 2,
    scorelessRun: state.scorelessRun,
    bagCount: state.bag.length,
    opponentRackCount: state.racks[opp].length,
    unseen: alphabetizeRack([...state.bag, ...state.racks[opp]]),
    history: toClientHistory(state, me, reveal),
    drawbacks: state.drawbacks ? toClientDrawbacks(state, me, reveal) : undefined,
    bs: state.bs ? toClientBs(state.bs, me) : undefined,
    ended: state.ended,
    endReason: state.endReason,
    final: state.ended ? viewFinal(state.final, me, state.racks[opp]) : null,
    opponentMood: state.opponentMood,
    // Who used help this game (games/cheese.js).
    cheese: { you: !!state.cheese?.[me], opponent: !!state.cheese?.[opp] },
    // The Daily: you'd already finished one that day (games/routes.js).
    replay: !!state.replay,
    // Off the record (games/archive.js): no stats, no cheese shown.
    offRecord: !!state.offRecord,
    // Coach (games/coach.js): your mulligans, and what he said if he stopped you.
    coach: coachView(state),
    // A rematch: the series so far, this game included once it's over.
    series: seriesView(state, me),
    // A bot game's clock (games/botClock.js); multiplayer sends its own.
    clock: state.clock && !state.multiplayer ? botClockView(state, opts.now ?? Date.now()) : undefined,
  };
}

// Both scores as `me` may see them. Drawbacks, until the game ends: a score
// cut that would give the opponent's drawback away stays hidden (you see
// their normal score), and so do points you've really scored from the
// opponent's Divine Gift. Anything that shows a player a live score uses
// this, never state.scores.
export function shownScores(state, me) {
  const opp = me === 1 ? 2 : 1;
  if (state.ended) return { mine: state.scores[me], theirs: state.scores[opp] };
  return {
    mine: state.scores[me] - (state.drawbacks?.giftPoints?.[me] ?? 0),
    theirs: state.scores[opp] + hiddenPointsOf(state, opp),
  };
}

// Points hidden from `player`'s opponent so far: Wally's in a bot game, the
// player's own tally in multiplayer (drawbacks.js hideScoreCut).
export function hiddenPointsOf(state, player) {
  const d = state.drawbacks;
  if (!d) return 0;
  if (!state.multiplayer) return player === 2 ? (d.wallyHiddenPoints ?? 0) : 0;
  return d.hiddenPoints?.[player] ?? 0;
}

// The final result from the viewer's side. Stored winner: 'player' = seat 1,
// 'bot' = seat 2 (names from before multiplayer); shown: 'player' = you.
function viewFinal(final, me, opponentRack) {
  if (me === 1) return { ...final, opponentRack };
  const swap = { player: 'bot', bot: 'player' };
  return {
    ...final,
    player1Score: final.player2Score,
    player2Score: final.player1Score,
    winner: swap[final.winner] ?? final.winner,
    opponentRack,
  };
}

// Drawbacks: your own drawback and rolls, the panel's turn info, your
// Minefield zone - and the opponent's drawback and zone only once revealed.
// (Field names `wally`/`wallyHiddenPoints` mean "the opponent".)
function toClientDrawbacks(state, me, revealOpponent) {
  const d = state.drawbacks;
  const opp = me === 1 ? 2 : 1;
  const view = (p) => (p === me ? 1 : 2);
  const turnIndex = state.history.length;
  const myTurn = state.currentPlayer === me && !state.ended;
  const turnInfoIsMine = d.turnInfo && (d.turnInfo.player ?? 1) === me;
  return {
    mine: d.ids[me],
    wally: revealOpponent ? d.ids[opp] : null,
    // Minefield zones are invisible to both players (even the holder) until
    // the game ends (Kevin, 2026-12-18).
    zones: revealOpponent ? d.zones.map(z => ({ ...z, holder: view(z.holder) })) : [],
    roll: myTurn ? (d.rolls[turnIndex] ?? null) : null,
    turnInfo: myTurn && turnInfoIsMine && d.turnInfo.turnIndex === turnIndex ? stripSeat(d.turnInfo) : null,
    loss: d.loss ? { ...d.loss, ...(d.loss.player ? { player: view(d.loss.player) } : {}) } : null,
    wallyHiddenPoints: state.ended ? hiddenPointsOf(state, opp) : 0,
    // Blast Door: your marked squares (both players' once the game ends).
    marked: d.marked?.[me] ?? [],
    opponentMarked: revealOpponent ? (d.marked?.[opp] ?? []) : [],
    // Scorched Earth: your off-limits squares. Demolition Derby: how many
    // bombs are waiting for you, never where.
    burned: d.burned?.[me] ?? [],
    bombCount: (d.bombs?.[me] ?? []).length,
    // Divine Gift: at game end, the points each side was given.
    giftPoints: state.ended ? { mine: d.giftPoints?.[me] ?? 0, theirs: d.giftPoints?.[opp] ?? 0 } : null,
    // Chromophobia / Blast Door: what each side lost at game end.
    endPenalties: d.endPenalties ? { mine: d.endPenalties[me] ?? 0, theirs: d.endPenalties[opp] ?? 0 } : null,
    changed: d.changed?.[me] ?? [],
    // Regicide / Decay / Goose Egg: what your tiles are worth to you, where
    // that isn't the normal value.
    values: {
      rack: d.values?.[me]?.rack ?? [],
      board: Object.entries(d.values?.[me]?.board ?? {}).map(([key, value]) => [...key.split(',').map(Number), value]),
    },
  };
}

const stripSeat = ({ player: _seat, ...info }) => info;

// Until the game ends, the opponent's entries show their normal scores and
// running totals wherever a score cut is being hidden (hiddenAfter: the
// points hidden so far, set on each such play).
// Divine Gift works the other way round: your own entries leave out the
// gift on your plays (giftBonus) and your running total the gift so far.
function toClientHistory(state, me, reveal) {
  let hiddenSoFar = 0;
  let giftSoFar = 0;
  return state.history.map((h) => {
    const isOpp = h.player !== me;
    if (isOpp && h.hiddenAfter != null) hiddenSoFar = h.hiddenAfter;
    if (!isOpp && h.giftAfter != null) giftSoFar = h.giftAfter;
    const entry = toClientHistoryEntry(h, state, me, reveal, isOpp ? hiddenSoFar : 0);
    if (!reveal && !isOpp && giftSoFar) {
      entry.score -= h.giftBonus ?? 0;
      entry.total -= giftSoFar;
    }
    return entry;
  });
}

function toClientHistoryEntry(h, state, me, reveal, hiddenSoFar = 0) {
  const isOpp = h.player !== me;
  // Bot games hide every cut on Wally's plays (as before multiplayer);
  // multiplayer hides only the cuts drawbacks.js marked as hidden.
  const cutHidden = !reveal && isOpp && h.fullScore != null && h.fullScore > h.score
    && (state.multiplayer ? h.hiddenAfter != null : h.player === 2);
  const entry = {
    player: h.player === me ? 1 : 2,
    isBot: !state.multiplayer && h.player === 2,
    type: h.type,
    placed: h.placed,
    words: h.words,
    score: cutHidden ? h.fullScore : h.score,
    total: reveal ? h.total : h.total + hiddenSoFar,
    isBingo: !!h.isBingo,
  };
  if (h.stepIn) entry.stepIn = true;
  if (h.ghosted) entry.ghosted = true; // Ghostly Presence turned this play's score to 0
  if (h.inchRank !== undefined) entry.inchRank = h.inchRank; // Inch: the move's rank (null = past 40th)
  // Coach: what he made of your move, and the better one. Only once it's over.
  if (h.coach && reveal) entry.coach = h.coach;
  if (!isOpp || reveal) {
    if (h.rack !== undefined) entry.rack = h.rack;
    if (h.exchanged) entry.exchanged = h.exchanged;
    if (h.blownUp) entry.blownUp = h.blownUp; // Demolition Derby: the word that hit a bomb
  }
  if (h.type === 'exchange') entry.exchangedCount = h.exchanged.length;
  // BS: the claim and how it was decided. Everything here was flipped face
  // up when it was decided, so it's public.
  if (h.bs) entry.bs = h.bs;
  return entry;
}

// BS (games/bs.js): a face-down play shows its owner everything, and its
// opponent only where the tiles are and the claim - never the letters, the
// real score or whether it's a bluff. The last resolution was flipped face
// up for both, so it's shown whole.
function toClientBs(bs, me) {
  const view = (p) => (p === me ? 1 : 2);
  const p = bs.pending;
  let pending = null;
  if (p) {
    pending = p.player === me
      ? { player: 1, tiles: p.tiles, claim: p.claim, realScore: p.realScore, invalidWords: p.invalidWords, bluff: p.bluff }
      : { player: 2, squares: p.tiles.map(({ row, col }) => ({ row, col })), claim: p.claim };
  }
  const last = bs.last ? { ...bs.last, player: view(bs.last.player), decider: view(bs.last.decider) } : null;
  return { pending, last };
}
