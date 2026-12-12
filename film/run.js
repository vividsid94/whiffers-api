// Film Room (whiffers FILM_ROOM_PLAN.md): two preset bots play one Classic
// game, run here turn by turn through the same engine as every other game.
// Each bot's move comes from Go the way it does in a normal game; Winny's
// from /winny-move, which also returns the candidates she weighed and
// their defense numbers (opponent's average reply, bingo %) for the page
// to show before her move lands.

import { createState, applyBotMove, applyExchange, applyPass, MoveError } from '../games/engine.js';
import { classicDeal } from '../games/daily.js';
import { postGo, goRequest } from '../games/go.js';
import { buildBoardForRequest } from '../rules/boardRequest.js';
import { OPPONENTS, getOpponent, pickBotMove, candidatesNeeded } from '../rules/opponents.js';

export const WINNY = { id: 'winny', name: 'Winny' };
// Who can be watched: Diana, Wally and Winny (the level bots - Rookie, Pro,
// All-Star - aren't worth the film).
const FILM_IDS = ['diana', 'wally', 'winny'];
export const FILM_BOTS = FILM_IDS.map((id) => (id === WINNY.id ? WINNY : OPPONENTS.find((o) => o.id === id)));
export const filmBot = (id) => FILM_BOTS.find((b) => b.id === id) ?? null;

// "You (as Winny)": the watcher picks Winny's moves from her candidate table
// so we can learn how they play defense (FILM_ROOM_PLAN.md). Local only -
// the server has to be started with FILM_HUMAN=1.
export const ME = { id: 'me', name: 'You (as Winny)' };
export const humanAllowed = () => process.env.FILM_HUMAN === '1';
export const seatBot = (id) => (id === ME.id ? (humanAllowed() ? ME : null) : filmBot(id));

// Plays one of Winny's moves (hers, or the one a person picked).
export function applyWinnyMove(state, seat, action, move, candidates = []) {
  if (action === 'pass' || !move) return applyPass(state, seat);
  if (action === 'exchange' || move.isExchange) {
    try {
      return applyExchange(state, seat, move.tiles.map((t) => t.letter));
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      return applyPass(state, seat);
    }
  }
  return applyFirstLegal(state, seat, move, candidates.map((c) => c.move));
}

const other = (seat) => (seat === 1 ? 2 : 1);
// Her endgame solve is capped at 10 s in Go; this leaves room for the sims.
const WINNY_TIMEOUT_MS = 45_000;

export function createFilmState(bots, lexicon) {
  const { bag, firstPlayer } = classicDeal();
  const state = createState({ mode: 'classic', lexicon, opponentId: bots[2], bag, firstPlayer });
  state.film = { bots: { 1: bots[1], 2: bots[2] } };
  return state;
}

// Tries `preferred`, then the rest, so one candidate Go and the engine
// disagree about can't stall the game (as games/bot.js does).
function applyFirstLegal(state, seat, preferred, candidates) {
  for (const move of [preferred, ...candidates.filter((c) => c !== preferred)].filter(Boolean)) {
    try {
      return applyBotMove(state, move, { player: seat });
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      console.error('Film: candidate rejected by engine:', err.reason);
    }
  }
  return applyPass(state, seat);
}

// Every tile the seat can't see: the bag plus the other rack.
const unseenFor = (state, seat) => [...state.bag, ...state.racks[other(seat)]].join('');

// Plays the current seat's turn. Returns { state, winny } - winny is null
// unless Winny moved: { how, candidates, pick } (pick = index into
// candidates, or -1).
//
// For "me" (a person playing Winny's seat) it returns { state, ask } instead
// when there's a real choice: ask = { candidates } (Wally's order), and the
// router waits for the pick (applyWinnyMove). Turns with one option, and the
// endgame, play themselves as Winny would.
export async function playFilmTurn(state) {
  const seat = state.currentPlayer;
  const botId = state.film.bots[seat];
  const me = state.scores[seat];
  const them = state.scores[other(seat)];

  if (botId === WINNY.id || botId === ME.id) {
    const explore = botId === ME.id;
    const body = {
      board: buildBoardForRequest(state.board, state.blankTiles),
      rack: state.racks[seat].join(''),
      unseen: unseenFor(state, seat),
      myScore: me,
      opponentScore: them,
      scorelessRun: state.scorelessRun,
      lexicon: state.lexicon,
      ...(explore ? { explore: true } : {}),
    };
    // A person: the list first (quick, shown at once), then the sims.
    const res = await postGo('/winny-move', explore ? { ...body, listOnly: true } : body, { timeoutMs: WINNY_TIMEOUT_MS });
    const candidates = res.candidates ?? [];
    if (explore && res.how === 'defense' && candidates.length > 1) {
      // The router sims in batches (simBatch(n): n more racks per move) so
      // the numbers fill in live.
      const simBatch = (n) => postGo('/winny-move', { ...body, sims: n }, { timeoutMs: WINNY_TIMEOUT_MS }).then((r) => r.candidates ?? []);
      return { state, ask: { candidates, simBatch } };
    }
    const same = (a, b) => !!a && !!b && a.position === b.position && a.word === b.word;
    const winny = { how: res.how, candidates, pick: candidates.findIndex((c) => same(c.move, res.move)) };
    return { state: applyWinnyMove(state, seat, res.action, res.move, candidates), winny };
  }

  const opponent = getOpponent(botId);
  if (opponent?.persona) {
    const turn = await postGo('/bot-turn', { ...goRequest(state, seat), persona: opponent.persona, myScore: me, opponentScore: them });
    if (turn.action === 'pass' || !turn.move) return { state: applyPass(state, seat), winny: null };
    if (turn.action === 'exchange' || turn.move.isExchange) {
      try {
        return { state: applyExchange(state, seat, turn.move.tiles.map((t) => t.letter)), winny: null };
      } catch (err) {
        if (!(err instanceof MoveError)) throw err;
        return { state: applyPass(state, seat), winny: null };
      }
    }
    return { state: applyFirstLegal(state, seat, turn.move, []), winny: null };
  }

  const data = await postGo('/generate-moves', { ...goRequest(state, seat), topN: candidatesNeeded(opponent) });
  const candidates = (data.moves || []).filter((m) => m.isExchange || m.tiles?.length > 0);
  const next = candidates.length === 0
    ? applyPass(state, seat)
    : applyFirstLegal(state, seat, pickBotMove(opponent, candidates), candidates);
  return { state: next, winny: null };
}
