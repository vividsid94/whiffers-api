// Film Room HTTP API (film/run.js plays the games). Signed in only.
//
//   GET  /film/bots          the bots you can pick
//   POST /film               { bots: [seat1Id, seat2Id] } -> { id }; one game at a time each
//   GET  /film/:id?after=N   events after the Nth: { status, bots, events, final, waiting }
//   POST /film/:id/pick      { index, reason? } - "You (as Winny)": the move you picked (and why)
//   POST /film/:id/reason    { turn, reason } - why (optional, after the pick)
//
// "You (as Winny)" (seat id 'me', local only - FILM_HUMAN=1): on Winny's
// turns with a real choice the game waits with `waiting` = her candidate
// table until the watcher picks. Every pick (with the whole table and the
// game situation) is appended to .local/winny-picks.jsonl so we can learn
// how they play defense; those games aren't saved to anyone's profile.
//
// The game runs here as fast as Go answers; the page paces the playback.
// Each event is one turn: the history entry, Winny's candidates when she
// moved, and the racks/scores/bag after it. Event 0 is the deal. A finished
// game is saved like any other (source 'film', both seats bots) and stays
// readable here for an hour; after that it's on /replays/:id.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { isAuthOrigin } from '../auth/auth.js';
import { getRequestUser } from '../auth/mount.js';
import { isAllowedOrigin } from '../games/routes.js';
import { assertTileConservation } from '../games/engine.js';
import { BotUnavailableError } from '../games/go.js';
import { saveFinished } from '../games/archive.js';
import { FILM_BOTS, ME, filmBot, seatBot, humanAllowed, createFilmState, playFilmTurn, applyWinnyMove } from './run.js';

const picksFile = () => process.env.FILM_PICKS_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.local', 'winny-picks.jsonl');
function logPick(line) {
  try {
    fs.mkdirSync(path.dirname(picksFile()), { recursive: true });
    fs.appendFileSync(picksFile(), JSON.stringify(line) + '\n');
  } catch (err) {
    console.error('Film: could not save the pick:', err.message);
  }
}
const boardRows = (state) => {
  const blanks = new Set(state.blankTiles.map((b) => `${b.row},${b.col}`));
  return state.board.map((row, r) => row.map((t, c) => (t ? (blanks.has(`${r},${c}`) ? String(t).toLowerCase() : String(t)) : '.')).join(''));
};
const tableRow = (c) => ({
  rank: c.staticRank, word: c.move.word, position: c.move.position, exchange: !!c.move.isExchange,
  tiles: (c.move.tiles ?? []).map((t) => t.letter).join(''), score: c.move.score, equity: c.equity, leave: c.leave,
  avgReply: c.avgReply, bingoPct: c.bingoPct,
});

const KEEP_MS = 60 * 60 * 1000;
// Why you picked a move (optional; whiffers FilmRoom REASONS).
const REASONS = ['lane', 'leave', 'setup', 'situation', 'gut'];
// "You (as Winny)": racks per move, asked for BATCH at a time.
const SIMS = 1000;
const BATCH = 200;

// Adds batches of sims into waiting.candidates (running averages) until
// each move has SIMS; a failed batch just ends it early.
async function simInBatches(waiting, simBatch) {
  const sum = waiting.candidates.map(() => ({ n: 0, score: 0, bingos: 0 }));
  try {
    while (waiting.sims < SIMS) {
      const batch = await simBatch(BATCH);
      if (batch.length !== sum.length) break;
      batch.forEach((c, i) => {
        sum[i].n += c.sims;
        sum[i].score += c.avgReply * c.sims;
        sum[i].bingos += (c.bingoPct / 100) * c.sims;
      });
      waiting.sims += BATCH;
      waiting.candidates = batch.map((c, i) => ({
        ...c,
        sims: sum[i].n,
        avgReply: sum[i].n ? sum[i].score / sum[i].n : 0,
        bingoPct: sum[i].n ? (100 * sum[i].bingos) / sum[i].n : 0,
      }));
    }
  } catch { /* keep what we have */ }
  waiting.simming = false;
}
const MAX_TURNS = 200;
const RETRIES = 3;

const snapshotOf = (state) => ({
  racks: { 1: state.racks[1].join(''), 2: state.racks[2].join('') },
  scores: { ...state.scores },
  bag: state.bag.length,
  currentPlayer: state.currentPlayer,
});

// getUser: tests only (stands in for the session lookup).
export function createFilmRouter({ auth = null, archive = null, run = playFilmTurn, rateLimits = true, getUser = null } = {}) {
  const router = express.Router();
  const films = new Map(); // id -> { id, userId, state, events, status, error, endedAt }

  router.use(cors((req, cb) => {
    const origin = req.get('Origin');
    cb(null, { origin: isAuthOrigin(origin) ? origin : isAllowedOrigin(origin) ? (origin || true) : false, credentials: isAuthOrigin(origin), allowedHeaders: ['Content-Type'], methods: ['GET', 'POST'] });
  }));
  router.use(express.json({ limit: '4kb' }));

  async function userFor(req) {
    if (getUser) return getUser(req);
    if (!auth) return null;
    const origin = req.get('Origin');
    if (origin && !isAuthOrigin(origin)) return null;
    try { return await getRequestUser(auth, req); } catch { return null; }
  }
  async function requireUser(req, res, next) {
    req.filmUser = await userFor(req);
    if (!req.filmUser) return res.status(401).json({ error: 'sign_in_required', reason: 'Sign in to use the Film Room' });
    next();
  }

  const createLimiter = rateLimits
    ? rateLimit({ windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: (req) => `u:${req.filmUser.id}`, message: { error: 'too_many_requests', reason: 'That is a lot of film - try again later' } })
    : (req, res, next) => next();

  function sweep(now = Date.now()) {
    for (const [id, f] of films) if (f.endedAt && now - f.endedAt > KEEP_MS) films.delete(id);
  }

  async function playOut(film) {
    let state = film.state;
    try {
      for (let turn = 0; turn < MAX_TURNS && !state.ended; turn++) {
        let result;
        for (let attempt = 1; ; attempt++) {
          try {
            result = await run(state);
            break;
          } catch (err) {
            if (!(err instanceof BotUnavailableError) || attempt >= RETRIES) throw err;
            await new Promise((r) => setTimeout(r, 2000 * attempt));
          }
        }
        let winny = result.winny;
        if (result.ask) {
          // "You (as Winny)": wait for the pick.
          const seat = state.currentPlayer;
          const asked = Date.now();
          // The list shows at once; the numbers fill in batch by batch
          // (like Ask Wilma (defense)) until every move has SIMS racks.
          // Same moves, same order every call.
          const waiting = { turn: film.events.length, candidates: result.ask.candidates, simming: !!result.ask.simBatch, sims: 0, of: SIMS };
          film.waiting = waiting;
          const simmed = result.ask.simBatch ? simInBatches(waiting, result.ask.simBatch) : Promise.resolve();
          const picked = await new Promise((resolve) => { film.resolvePick = resolve; });
          const index = picked?.index ?? null;
          await simmed;
          film.waiting = null;
          film.resolvePick = null;
          if (index == null) throw new Error('abandoned');
          result.ask.candidates = waiting.candidates;
          const c = result.ask.candidates[index];
          const them = seat === 1 ? 2 : 1;
          logPick({
            type: 'pick', film: film.id, turn: film.events.length, at: new Date().toISOString(), ms: Date.now() - asked,
            opponent: state.film.bots[them], rack: state.racks[seat].join(''), myScore: state.scores[seat], oppScore: state.scores[them],
            bag: state.bag.length, board: boardRows(state), pick: index, pickRank: c.staticRank, reason: picked.reason ?? null, candidates: result.ask.candidates.map(tableRow),
          });
          const { candidates } = result.ask;
          result = { state: applyWinnyMove(state, seat, c.move.isExchange ? 'exchange' : 'play', c.move, candidates) };
          winny = { how: 'you', candidates, pick: index };
        }
        state = result.state;
        assertTileConservation(state);
        film.state = state;
        film.events.push({ entry: state.history[state.history.length - 1] ?? null, winny, ...snapshotOf(state) });
      }
      film.status = state.ended ? 'done' : 'error';
      const human = Object.values(state.film.bots).includes(ME.id);
      if (!state.ended) film.error = 'The game ran too long';
      else if (human) {
        const seat = state.film.bots[1] === ME.id ? 1 : 2;
        logPick({ type: 'game', film: film.id, at: new Date().toISOString(), opponent: state.film.bots[seat === 1 ? 2 : 1], you: state.scores[seat], them: state.scores[seat === 1 ? 2 : 1] });
      } else {
        await saveFinished(archive, {
          id: film.id,
          source: 'film',
          mode: 'classic',
          lexicon: state.lexicon,
          dailyDate: null,
          seats: {
            1: { userId: null, name: filmBot(state.film.bots[1]).name, guest: false, botId: state.film.bots[1] },
            2: { userId: null, name: filmBot(state.film.bots[2]).name, guest: false, botId: state.film.bots[2] },
          },
          settings: null,
          watchedBy: film.userId,
          state,
          endedAt: Date.now(),
        });
      }
    } catch (err) {
      if (err.message === 'abandoned') {
        film.status = 'error';
        film.error = 'Left';
        film.endedAt = Date.now();
        return;
      }
      console.error(`Film ${film.id} stopped:`, err.message);
      film.status = 'error';
      film.error = err instanceof BotUnavailableError ? 'The bots lost connection - try again' : 'Something went wrong';
    }
    film.endedAt = Date.now();
  }

  router.get('/bots', (req, res) => res.json({ bots: [...FILM_BOTS, ...(humanAllowed() ? [ME] : [])].map(({ id, name }) => ({ id, name })) }));

  router.post('/', requireUser, createLimiter, (req, res) => {
    sweep();
    const ids = req.body?.bots;
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(seatBot) || ids[0] === ids[1]) {
      return res.status(400).json({ error: 'invalid_request', reason: 'Pick two different bots' });
    }
    for (const f of films.values()) {
      // A game waiting on your pick gives way to a new one.
      if (f.userId === req.filmUser.id && f.status === 'running' && f.resolvePick) { f.resolvePick(null); continue; }
      if (f.userId === req.filmUser.id && f.status === 'running') {
        return res.status(409).json({ error: 'busy', reason: 'Your last game is still going', id: f.id });
      }
    }
    const id = crypto.randomUUID();
    const state = createFilmState({ 1: ids[0], 2: ids[1] }, 'NWL23');
    const film = { id, userId: req.filmUser.id, state, status: 'running', error: null, endedAt: null, events: [] };
    film.events.push({ entry: null, winny: null, ...snapshotOf(state) });
    films.set(id, film);
    playOut(film);
    res.status(201).json({ id });
  });

  router.get('/:id', requireUser, (req, res) => {
    const film = films.get(req.params.id);
    if (!film || film.userId !== req.filmUser.id) return res.status(404).json({ error: 'not_found' });
    const after = Math.max(-1, Number.parseInt(req.query.after, 10) || -1);
    res.json({
      id: film.id,
      status: film.status,
      error: film.error,
      bots: { 1: film.state.film.bots[1], 2: film.state.film.bots[2] },
      firstPlayer: film.state.firstPlayer,
      from: after + 1,
      events: film.events.slice(after + 1),
      final: film.state.ended ? film.state.final : null,
      endReason: film.state.endReason,
      waiting: film.waiting ?? null,
    });
  });

  router.post('/:id/pick', requireUser, (req, res) => {
    const film = films.get(req.params.id);
    if (!film || film.userId !== req.filmUser.id) return res.status(404).json({ error: 'not_found' });
    const index = req.body?.index;
    if (!film.waiting || !film.resolvePick) return res.status(409).json({ error: 'not_waiting' });
    if (film.waiting.simming) return res.status(409).json({ error: 'still_simming' });
    if (!Number.isInteger(index) || index < 0 || index >= film.waiting.candidates.length) return res.status(400).json({ error: 'invalid_request' });
    const reason = REASONS.includes(req.body?.reason) ? req.body.reason : null;
    film.resolvePick({ index, reason });
    res.json({ ok: true });
  });

  router.post('/:id/reason', requireUser, (req, res) => {
    const film = films.get(req.params.id);
    if (!film || film.userId !== req.filmUser.id) return res.status(404).json({ error: 'not_found' });
    const { turn, reason } = req.body ?? {};
    if (!Number.isInteger(turn) || !REASONS.includes(reason)) return res.status(400).json({ error: 'invalid_request' });
    logPick({ type: 'reason', film: film.id, turn, reason, at: new Date().toISOString() });
    res.json({ ok: true });
  });

  return router;
}
