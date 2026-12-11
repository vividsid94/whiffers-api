// Film Room HTTP API (film/run.js plays the games). Signed in only.
//
//   GET  /film/bots          the bots you can pick
//   POST /film               { bots: [seat1Id, seat2Id] } -> { id }; one game at a time each
//   GET  /film/:id?after=N   events after the Nth: { status, bots, events, final }
//
// The game runs here as fast as Go answers; the page paces the playback.
// Each event is one turn: the history entry, Winny's candidates when she
// moved, and the racks/scores/bag after it. Event 0 is the deal. A finished
// game is saved like any other (source 'film', both seats bots) and stays
// readable here for an hour; after that it's on /replays/:id.

import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { isAuthOrigin } from '../auth/auth.js';
import { getRequestUser } from '../auth/mount.js';
import { isAllowedOrigin } from '../games/routes.js';
import { assertTileConservation } from '../games/engine.js';
import { BotUnavailableError } from '../games/go.js';
import { saveFinished } from '../games/archive.js';
import { FILM_BOTS, filmBot, createFilmState, playFilmTurn } from './run.js';

const KEEP_MS = 60 * 60 * 1000;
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
        state = result.state;
        assertTileConservation(state);
        film.state = state;
        film.events.push({ entry: state.history[state.history.length - 1] ?? null, winny: result.winny, ...snapshotOf(state) });
      }
      film.status = state.ended ? 'done' : 'error';
      if (!state.ended) film.error = 'The game ran too long';
      else {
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
      console.error(`Film ${film.id} stopped:`, err.message);
      film.status = 'error';
      film.error = err instanceof BotUnavailableError ? 'The bots lost connection - try again' : 'Something went wrong';
    }
    film.endedAt = Date.now();
  }

  router.get('/bots', (req, res) => res.json({ bots: FILM_BOTS.map(({ id, name }) => ({ id, name })) }));

  router.post('/', requireUser, createLimiter, (req, res) => {
    sweep();
    const ids = req.body?.bots;
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(filmBot) || ids[0] === ids[1]) {
      return res.status(400).json({ error: 'invalid_request', reason: 'Pick two different bots' });
    }
    for (const f of films.values()) {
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
    });
  });

  return router;
}
