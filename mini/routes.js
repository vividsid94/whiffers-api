// HTTP API for Daily Starter (whiffers/MINI_DAILY_PLAN.md): the short daily on
// an 11x11 board against Wally Jr. Mounted at /mini by index.js. As with
// /games, a secret token from the start of the game is what lets you play it;
// signed in, your account does too, so you can carry on from another device.
//
//   POST /mini               { date, fresh? }: start the day's game. Signed in, you
//                            get yours back instead: the one you're playing, or
//                            your finished one (fresh: true starts a new one)
//   POST /mini/:id/load      the game as it is now
//   POST /mini/:id/play      { tiles }
//   POST /mini/:id/swap      { tiles }: letters, '?' for a blank
//   POST /mini/:id/pass
//   POST /mini/:id/resign
//   POST /mini/:id/bot-turn  Wally Jr.'s turn again, if Go was down
//   GET  /mini/leaderboard?date= or ?week=  a day's list, or the list of the
//                            week that day is in (leaderboard.js)
//   GET  /mini/leaderboard/top              the homepage's first three
//                            Both: ?game=play (Daily Play, the default) or starter
//
// Moves carry clientMoveId and expectedVersion, as in /games, and answer
// { state } with Wally Jr.'s reply already played: it's in state.history.
// state.botPending means he couldn't be reached; your move is saved.

import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { MoveError } from '../games/engine.js';
import { BotUnavailableError } from '../games/go.js';
import { getTodayDateKey } from '../games/daily.js';
import { isValidWord } from '../games/dictionary.js';
import { HttpError, bad, hashToken, isAllowedOrigin, parseExchangeLetters, parseMoveMeta, parseTiles, tokenOpens, UUID_RE } from '../games/routes.js';
import { getRequestUser } from '../auth/mount.js';
import { isAuthOrigin } from '../auth/auth.js';
import { botTurn, makeRecap } from './bot.js';
import { dealFor, PREMIUMS, SIZE } from './deal.js';
import { assertAllTiles, LEXICON, newGame, pass, play, resign, swap, toView } from './game.js';
import { createLeaderboard, GAMES } from './leaderboard.js';
import { findMini, insertMini, loadMini, saveMini, saveRecap } from './repo.js';

// opts.archive: finished Daily Play games, for its leaderboard. opts.today: the
// date, for tests.
export function createMiniRouter(pool, { auth = null, archive = null, today = getTodayDateKey } = {}) {
  const router = express.Router();
  router.use(cors((req, cb) => {
    const origin = req.get('Origin');
    const creds = isAuthOrigin(origin);
    cb(null, {
      origin: creds || isAllowedOrigin(origin) ? (origin || true) : false,
      credentials: creds,
      allowedHeaders: ['Content-Type', 'X-Game-Token'],
      methods: ['GET', 'POST'],
    });
  }));
  router.use(express.json({ limit: '16kb', type: ['application/json', 'text/plain'] }));

  const startLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
  const moveLimiter = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false });

  const listLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });
  const leaderboard = createLeaderboard(pool, { auth, archive });
  if (archive) archive.onSaved = (record) => { if (record.mode === 'daily') leaderboard.changed('play', record.dailyDate); };

  // Who's signed in, or null. Their cookie only counts from the Whiffers sites.
  async function userIdOf(req) {
    const origin = req.get('Origin');
    if (!auth || (origin && !isAuthOrigin(origin))) return null;
    try {
      return (await getRequestUser(auth, req))?.id ?? null;
    } catch {
      return null;
    }
  }

  async function ownGame(req) {
    const row = UUID_RE.test(req.params.id) ? await loadMini(pool, req.params.id) : null;
    if (row && (tokenOpens(req, row) || (row.user_id && row.user_id === await userIdOf(req)))) return row;
    throw new HttpError(404, { error: 'game_not_found' }); // not there or not yours: the same answer
  }

  const viewOf = (row) => toView(row, row.state);

  // Wally Jr.'s reply, or the state as it is if he can't be reached.
  async function withReply(id, state) {
    if (state.ended || state.turn !== 2) return state;
    try {
      return await botTurn(state);
    } catch (err) {
      if (!(err instanceof BotUnavailableError)) throw err;
      console.error(`Starter ${id}: Wally Jr. pending -`, err.message);
      return state;
    }
  }

  async function save(row, state, clientMoveId = null) {
    assertAllTiles(state);
    const saved = await saveMini(pool, row, state, clientMoveId);
    if (saved?.counts) leaderboard.changed('starter', state.day);
    return withRecap(saved);
  }

  // A finished game's top words, once Go has answered.
  async function withRecap(row) {
    if (!row?.state.ended || row.state.recap) return row;
    const recap = await makeRecap(row.state);
    if (!recap) return row;
    await saveRecap(pool, row.id, recap);
    return { ...row, state: { ...row.state, recap } };
  }

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (err) {
      next(err);
    }
  };

  // A real day, not in the future.
  const pastDay = (key) => {
    if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key) || key > today()) throw bad();
    const at = new Date(`${key}T12:00:00Z`);
    if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== key) throw bad();
    return key;
  };
  const gameOf = (req) => {
    const game = req.query.game ?? 'play';
    if (!GAMES.includes(game)) throw bad();
    return game;
  };
  router.get('/leaderboard', listLimiter, route(async (req, res) => {
    const game = gameOf(req);
    const { week, date } = req.query;
    const day = pastDay(week ?? date ?? today());
    const userId = await userIdOf(req);
    res.set('Cache-Control', 'no-store');
    res.json(await leaderboard[week === undefined ? 'day' : 'week'](game, day, userId));
  }));
  router.get('/leaderboard/top', listLimiter, route(async (req, res) => {
    const game = gameOf(req);
    const userId = await userIdOf(req);
    res.set('Cache-Control', 'no-store');
    res.json(await leaderboard.top(game, today(), userId));
  }));

  router.post('/', startLimiter, route(async (req, res) => {
    const deal = dealFor(req.body?.date, today());
    if (!deal) throw new HttpError(404, { error: 'no_board' });
    const userId = await userIdOf(req);
    const setup = { size: SIZE, premiums: PREMIUMS };
    if (userId && req.body?.fresh !== true) {
      const yours = await findMini(pool, userId, deal.date);
      if (yours) return res.json({ ...setup, state: viewOf(await withRecap(yours)) });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const row = await insertMini(pool, { id: crypto.randomUUID(), tokenHash: hashToken(token), userId, state: newGame(deal) });
    res.status(201).json({ ...setup, token, state: viewOf(row) });
  }));

  router.post('/:id/load', moveLimiter, route(async (req, res) => {
    const row = await withRecap(await ownGame(req));
    res.json({ size: SIZE, premiums: PREMIUMS, state: viewOf(row) });
  }));

  // Your move, then his, saved together.
  const move = (apply) => route(async (req, res) => {
    const { clientMoveId, expectedVersion } = parseMoveMeta(req.body);
    const change = apply(req.body);
    const row = await ownGame(req);
    // The same move sent again (its answer was lost): it's already in.
    if (row.last_client_move_id === clientMoveId) return res.json({ state: viewOf(await withRecap(row)) });
    if (row.version !== expectedVersion) throw new HttpError(409, { error: 'version_conflict', state: viewOf(row) });
    let mine;
    try {
      mine = change(row.state);
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      if (err.code === 'invalid_move') {
        throw new HttpError(422, {
          error: 'invalid_move', reason: err.reason, invalidWords: err.invalidWords ?? [], invalidWordCoords: err.invalidWordCoords ?? [],
        });
      }
      throw new HttpError(err.code === 'game_over' ? 410 : 409, { error: err.code, state: viewOf(row) });
    }
    const saved = await save(row, await withReply(row.id, mine), clientMoveId);
    if (saved) return res.json({ state: viewOf(saved) });
    // Something was saved first: this same move sent twice, or another tab.
    const now = await loadMini(pool, row.id);
    if (now.last_client_move_id === clientMoveId) return res.json({ state: viewOf(await withRecap(now)) });
    throw new HttpError(409, { error: 'version_conflict', state: viewOf(now) });
  });

  router.post('/:id/play', moveLimiter, move((body) => {
    const tiles = parseTiles(body?.tiles, SIZE);
    return (state) => play(state, 1, tiles, { isWord: (w) => isValidWord(LEXICON, w) });
  }));
  router.post('/:id/swap', moveLimiter, move((body) => {
    const letters = parseExchangeLetters(body?.tiles);
    return (state) => swap(state, letters);
  }));
  router.post('/:id/pass', moveLimiter, move(() => (state) => pass(state, 1)));
  router.post('/:id/resign', moveLimiter, move(() => (state) => resign(state)));

  router.post('/:id/bot-turn', moveLimiter, route(async (req, res) => {
    const row = await ownGame(req);
    if (row.state.ended || row.state.turn !== 2) return res.json({ state: viewOf(row) });
    const after = await withReply(row.id, row.state);
    if (after === row.state) throw new HttpError(503, { error: 'bot_unavailable', state: viewOf(row) });
    const saved = await save(row, after) ?? await loadMini(pool, row.id);
    res.json({ state: viewOf(saved) });
  }));

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    if (err.type === 'entity.too.large' || err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_request' });
    const requestId = crypto.randomUUID();
    console.error(`[mini ${requestId}]`, err);
    res.status(500).json({ error: 'internal_error', requestId });
  });

  return router;
}
