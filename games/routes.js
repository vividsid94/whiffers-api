// HTTP API for server-run games (Classic, Daily, Drawbacks). Mounted at /games by
// index.js. Ownership is a secret token handed out at creation - no
// accounts: whoever holds it can move in that game, nobody else can (a
// wrong token looks exactly like a missing game). Only a sha256 of the
// token is stored.
//
//   POST /games                     create; bot may owe the first move (botPending)
//   GET  /games/:id                 current snapshot (resume / resync)
//   POST /games/:id/play            human word play, then the bot replies
//   POST /games/:id/exchange        human exchange, then the bot replies
//   POST /games/:id/pass            human pass, then the bot replies
//   POST /games/:id/resign          human resigns
//   POST /games/:id/bot-turn        run a pending bot turn (bot first, or Go was down)
//
// A move response is { human, afterHuman, bot, state }: afterHuman is the
// snapshot right after the human's move, so the client can show it before
// staging the bot's reply; bot is null (game ended), { status: 'done', ... }
// or { status: 'pending' } (Go unreachable - retry with /bot-turn; never a pass),
// or { status: 'deferred' } (the client sent deferBot: true and will call
// /bot-turn itself, so the human's move is answered without waiting on Wally).

import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import {
  createState, applyHumanPlay, applyExchange, applyPass, applyResign,
  assertTileConservation, MoveError,
} from './engine.js';
import { toClientSnapshot } from './view.js';
import { runBotTurn, summarizeBotMove, BotUnavailableError } from './bot.js';
import { classicDeal, dailyDeal, isDailyAvailable, isPlayableDailyDate } from './daily.js';
import { isValidWord, SUPPORTED_GAME_LEXICONS } from './dictionary.js';
import { insertGame, loadGame, saveGame } from './repo.js';
import { saveFinished } from './archive.js';
import { markCheese } from './cheese.js';
import { getRequestUser, publicUser } from '../auth/mount.js';
import { isAuthOrigin } from '../auth/auth.js';
import { OPPONENTS, DEFAULT_OPPONENT_ID } from '../rules/opponents.js';
import {
  createDrawbackState, applyOpeningDeal, prepareHumanTurn, applyHumanDrawbackPlay, applyHumanDrawbackExchange,
  afterDrawbackMove, DrawbacksUnavailableError, DRAWBACK_IDS,
} from './drawbacks.js';

const MODES = ['classic', 'daily', 'drawbacks'];
const OPPONENT_IDS = OPPONENTS.map(o => o.id);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MOVE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// The live site and its subdomains (www., staging.), Railway-hosted builds
// and local dev by default; ALLOWED_ORIGINS (comma-separated) adds more. CORS
// isn't the lock - the token is - it just keeps other sites from driving games
// in a visitor's tab.
const extraOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
export function isAllowedOrigin(origin) {
  if (!origin) return true; // same-origin, curl, server-to-server
  if (extraOrigins.includes(origin)) return true;
  return /^https:\/\/([a-z0-9-]+\.)?(whiffers230|tileturnover)\.com$/.test(origin)
    || /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/.test(origin)
    || /^http:\/\/localhost:\d+$/.test(origin);
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest();

class HttpError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

function bad(reason) {
  return new HttpError(400, { error: 'invalid_request', reason });
}

function parseTiles(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 tiles');
  return raw.map((t) => {
    if (!t || typeof t !== 'object') throw bad('bad tile');
    const { row, col, letter, isBlank } = t;
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row > 14 || col < 0 || col > 14) throw bad('tile off the board');
    if (typeof letter !== 'string' || !/^[A-Z]$/.test(letter)) throw bad('tile letter must be A-Z');
    if (isBlank !== undefined && typeof isBlank !== 'boolean') throw bad('isBlank must be true/false');
    return { row, col, letter, isBlank: !!isBlank };
  });
}

function parseExchangeLetters(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 letters');
  return raw.map((t) => {
    if (typeof t !== 'string' || !/^[A-Z?]$/.test(t)) throw bad('exchange tiles must be A-Z or ?');
    return t;
  });
}

function parseMoveMeta(body) {
  const { clientMoveId, expectedVersion } = body ?? {};
  if (typeof clientMoveId !== 'string' || !MOVE_ID_RE.test(clientMoveId)) throw bad('clientMoveId required');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw bad('expectedVersion required');
  return { clientMoveId, expectedVersion };
}

// Loads the game and checks the token in constant time. Missing game and
// wrong token are deliberately the same 404. The token comes in the
// X-Game-Token header or, for "simple" requests, as body.token.
async function loadOwnedGame(pool, req) {
  const { id } = req.params;
  const token = req.get('X-Game-Token') ?? req.body?.token;
  if (!UUID_RE.test(id) || typeof token !== 'string' || token.length < 20 || token.length > 100) {
    throw new HttpError(404, { error: 'game_not_found' });
  }
  const row = await loadGame(pool, id);
  const given = hashToken(token);
  if (!row || row.token_hash.length !== given.length || !crypto.timingSafeEqual(row.token_hash, given)) {
    throw new HttpError(404, { error: 'game_not_found' });
  }
  return row;
}

// Drawbacks: Go judges the drawback rules, so when it can't be reached a
// human move can't be judged either - the same 503 a pending bot turn gets,
// and the client holds the game until it's back.
function unavailable(snapshot) {
  return new HttpError(503, { error: 'bot_unavailable', state: snapshot });
}

// Drawbacks: the start screen's Testing picker can force either side's
// drawback - { player, wally }, each an id or null for random.
function parseDrawbackPicks(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object') throw bad('drawbackIds must be an object');
  const pick = (v) => {
    if (v == null) return undefined;
    if (!DRAWBACK_IDS.includes(v)) throw bad('unknown drawback id');
    return v;
  };
  return { player: pick(raw.player), wally: pick(raw.wally) };
}

function moveErrorToHttp(err, snapshot) {
  if (err.code === 'invalid_move') {
    return new HttpError(422, {
      error: 'invalid_move',
      reason: err.reason,
      invalidWords: err.invalidWords ?? [],
      invalidWordCoords: err.invalidWordCoords ?? [],
    });
  }
  if (err.code === 'game_over') return new HttpError(410, { error: 'game_over', state: snapshot });
  return new HttpError(409, { error: err.code, state: snapshot });
}

function humanSummary(state) {
  const entry = [...state.history].reverse().find(h => h.player === 1);
  return {
    type: entry.type,
    words: entry.words,
    score: entry.score,
    total: entry.total,
    placed: entry.placed,
    isBingo: !!entry.isBingo,
  };
}

// opts.auth: Better Auth (or null) - a signed-in player's games are recorded
// against their account. opts.archive: where finished games with a
// signed-in player are saved (games/archive.js).
export function createGamesRouter(pool, { auth = null, archive = null } = {}) {
  const router = express.Router();

  // Signed-in requests (cookies) only from the Whiffers sites; everyone else
  // as before.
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

  async function signedInPlayer(req) {
    if (!auth) return null;
    // A sign-in cookie only counts from the Whiffers sites: without a
    // preflight, any site could make the browser send one along.
    const origin = req.get('Origin');
    if (origin && !isAuthOrigin(origin)) return null;
    try {
      const user = await getRequestUser(auth, req);
      if (!user) return null;
      return { userId: user.id, userName: publicUser(user).username || user.name || 'Player' };
    } catch {
      return null;
    }
  }

  // A game that just ended, with a signed-in player: save it to their
  // account. Never holds up the answer to the player.
  function archiveIfEnded(row, before, after) {
    if (!archive || !row.user_id || before.ended || !after.ended) return;
    const botName = OPPONENTS.find(o => o.id === after.opponentId)?.name ?? 'Wally';
    saveFinished(archive, {
      id: row.id,
      source: 'bot',
      mode: after.mode,
      lexicon: after.lexicon,
      dailyDate: after.dailyDate ?? null,
      seats: {
        1: { userId: row.user_id, name: row.user_name, guest: false, botId: null },
        2: { userId: null, name: botName, guest: false, botId: after.opponentId },
      },
      settings: null,
      state: after,
      endedAt: Date.now(),
    });
  }
// "Simple" requests (no CORS preflight, so one round trip fewer): the
// browser sends JSON labelled text/plain, with the game's key inside the
// body rather than in a custom header. Both forms are accepted.
  router.use(express.json({ limit: '16kb', type: ['application/json', 'text/plain'] }));

  // Wally's head start: the moment it becomes his turn (your move saved, or
  // a new game where he goes first), start working out his reply, so his
  // thinking overlaps the trip back to the browser and its /bot-turn request
  // instead of starting only when that arrives. Keyed by the saved version,
  // so it's only ever used for exactly the position it was worked out from.
  // In memory: there's one API instance, and an unused one expires.
  const headStarts = new Map(); // `${gameId}:${version}` -> Promise<state>
  const HEAD_START_TTL_MS = 60_000;
  const botReply = async (state) => {
    let next = (await runBotTurn(state)).state;
    next = await afterDrawbackMove(state, next);
    return prepareHumanTurn(next);
  };
  function startBotEarly(gameId, version, state) {
    if (state.ended || state.currentPlayer !== 2) return;
    const key = `${gameId}:${version}`;
    const reply = botReply(state);
    reply.catch(() => {}); // a failure is dealt with when /bot-turn asks
    headStarts.set(key, reply);
    setTimeout(() => { if (headStarts.get(key) === reply) headStarts.delete(key); }, HEAD_START_TTL_MS).unref?.();
  }
  function takeHeadStart(gameId, version) {
    const key = `${gameId}:${version}`;
    const reply = headStarts.get(key);
    headStarts.delete(key);
    return reply ?? null;
  }

  const createLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
  const moveLimiter = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false });

  router.post('/', createLimiter, async (req, res, next) => {
    try {
      const { mode, lexicon = 'NWL23', opponentId = DEFAULT_OPPONENT_ID, dailyDate } = req.body ?? {};
      if (!MODES.includes(mode)) throw bad('mode must be classic, daily or drawbacks');
      if (!SUPPORTED_GAME_LEXICONS.includes(lexicon)) throw bad('unsupported lexicon');
      if (!OPPONENT_IDS.includes(opponentId)) throw bad('unknown opponent');

      let deal;
      let date = null;
      let opponent = opponentId;
      if (mode === 'daily') {
        if (!isDailyAvailable()) throw new HttpError(503, { error: 'daily_unavailable' });
        if (!isPlayableDailyDate(dailyDate)) throw bad('dailyDate must be a real day, not in the future');
        date = dailyDate;
        opponent = DEFAULT_OPPONENT_ID; // the Daily is always full-strength Wally
        deal = dailyDeal(date);
      } else {
        deal = classicDeal();
      }
      const picks = mode === 'drawbacks' ? parseDrawbackPicks(req.body?.drawbackIds) : null;
      if (mode === 'drawbacks') opponent = DEFAULT_OPPONENT_ID; // Drawbacks is always against Wally

      let state = createState({ mode, lexicon, opponentId: opponent, dailyDate: date, ...deal });
      if (mode === 'drawbacks') {
        state.drawbacks = createDrawbackState(picks);
        state = applyOpeningDeal(state);
        state = await prepareHumanTurn(state);
      }
      assertTileConservation(state);
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(32).toString('base64url');
      const player = await signedInPlayer(req);
      await insertGame(pool, { id, tokenHash: hashToken(token), mode, lexicon, opponentId: opponent, dailyDate: date, state, userId: player?.userId, userName: player?.userName });
      startBotEarly(id, 0, state);
      res.status(201).json({ gameId: id, token, state: toClientSnapshot(id, 0, state) });
    } catch (err) {
      next(err);
    }
  });

  // The game as it is now. GET with the X-Game-Token header, or POST
  // /:id/load with the token in the body (a "simple" request).
  // ?peek=1: reveal Wally's drawback mid-game (the panel's "Peek (test)").
  const loadRoute = async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req);
      res.json({ state: toClientSnapshot(row.id, row.version, row.state, { peek: req.query.peek === '1' }) });
    } catch (err) {
      next(err);
    }
  };
  router.get('/:id', moveLimiter, loadRoute);
  router.post('/:id/load', moveLimiter, loadRoute);

  // Shared body of play / exchange / pass: apply the human move, let the
  // bot reply (if Go answers in time), save once, answer.
  async function humanMove(req, res, applyHuman) {
    const meta = parseMoveMeta(req.body);
    const row = await loadOwnedGame(pool, req);

    // A retry of a move that already landed (response lost on the way back):
    // answer with what was sent, refreshed to the current state.
    if (row.last_client_move_id === meta.clientMoveId && row.last_response) {
      return res.json({ ...row.last_response, state: toClientSnapshot(row.id, row.version, row.state) });
    }
    const current = toClientSnapshot(row.id, row.version, row.state);
    if (meta.expectedVersion !== row.version) {
      throw new HttpError(409, { error: 'version_conflict', state: current });
    }

    let afterHuman;
    try {
      afterHuman = await applyHuman(row.state);
      afterHuman = await afterDrawbackMove(row.state, afterHuman);
    } catch (err) {
      if (err instanceof MoveError) throw moveErrorToHttp(err, current);
      if (err instanceof DrawbacksUnavailableError) {
        console.error(`Game ${row.id}: drawbacks unavailable -`, err.message);
        throw unavailable(current);
      }
      throw err;
    }
    assertTileConservation(afterHuman);

    let final = afterHuman;
    let bot = null;
    // deferBot: answer the human's move straight away and let the client
    // ask for Wally's reply with /bot-turn - so the human's tiles and move
    // sound land at once instead of waiting for Wally to think.
    if (req.body?.deferBot === true && !afterHuman.ended && afterHuman.currentPlayer === 2) {
      bot = { status: 'deferred' };
    } else if (!afterHuman.ended && afterHuman.currentPlayer === 2) {
      try {
        final = (await runBotTurn(afterHuman)).state;
        final = await afterDrawbackMove(afterHuman, final);
        assertTileConservation(final);
        bot = summarizeBotMove(afterHuman, final);
      } catch (err) {
        if (!(err instanceof BotUnavailableError) && !(err instanceof DrawbacksUnavailableError)) throw err;
        console.error(`Game ${row.id}: bot pending -`, err.message);
        final = afterHuman;
        bot = { status: 'pending' };
      }
    }
    final = await prepareHumanTurn(final);

    // The save bumps the version by exactly one, so the reply (which carries
    // it) is built first and stored with the state in a single write - the
    // retry cache. afterHuman's version is the one saved when the bot didn't
    // move; otherwise the client only needs it to draw the in-between board.
    const newVersion = row.version + 1;
    const body = {
      human: humanSummary(afterHuman),
      afterHuman: toClientSnapshot(row.id, newVersion, afterHuman),
      bot,
      state: toClientSnapshot(row.id, newVersion, final),
    };
    const saved = await saveGame(pool, row.id, row.version, final, { clientMoveId: meta.clientMoveId, response: body });
    if (saved === null) {
      const fresh = await loadGame(pool, row.id);
      throw new HttpError(409, { error: 'version_conflict', state: toClientSnapshot(fresh.id, fresh.version, fresh.state) });
    }
    archiveIfEnded(row, row.state, final);
    if (bot?.status === 'deferred') startBotEarly(row.id, newVersion, final);
    res.json(body);
  }

  router.post('/:id/play', moveLimiter, async (req, res, next) => {
    try {
      const tiles = parseTiles(req.body?.tiles);
      await humanMove(req, res, (state) => {
        const isValid = (w) => isValidWord(state.lexicon, w);
        return state.mode === 'drawbacks' ? applyHumanDrawbackPlay(state, tiles, isValid) : applyHumanPlay(state, tiles, isValid);
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/exchange', moveLimiter, async (req, res, next) => {
    try {
      const letters = parseExchangeLetters(req.body?.tiles);
      await humanMove(req, res, (state) => (state.mode === 'drawbacks'
        ? applyHumanDrawbackExchange(state, letters)
        : applyExchange(state, 1, letters)));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/pass', moveLimiter, async (req, res, next) => {
    try {
      await humanMove(req, res, (state) => applyPass(state, 1));
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/resign', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req);
      let ended;
      try {
        ended = applyResign(row.state);
      } catch (err) {
        if (err instanceof MoveError) throw moveErrorToHttp(err, toClientSnapshot(row.id, row.version, row.state));
        throw err;
      }
      // reason 'timeout': the player's clock ran out (the browser runs the
      // clock in games against a bot) - recorded as a loss on time.
      if (req.body?.reason === 'timeout') ended = { ...ended, endReason: 'timeout' };
      const newVersion = await saveGame(pool, row.id, row.version, ended);
      if (newVersion === null) throw new HttpError(409, { error: 'version_conflict' });
      archiveIfEnded(row, row.state, ended);
      res.json({ state: toClientSnapshot(row.id, newVersion, ended) });
    } catch (err) {
      next(err);
    }
  });

  // You opened help mid-game (Word Lookup, Ask Wally, Ask Wilma, Analysis):
  // the game is cheese. Nothing happens once it's over.
  router.post('/:id/cheese', moveLimiter, async (req, res, next) => {
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const row = await loadOwnedGame(pool, req);
        const marked = markCheese(row.state, 1);
        if (marked === row.state) return res.json({ cheese: !!row.state.cheese?.[1] });
        if ((await saveGame(pool, row.id, row.version, marked)) !== null) return res.json({ cheese: true });
      }
      throw new HttpError(409, { error: 'version_conflict' });
    } catch (err) {
      next(err);
    }
  });

  // The bot's turn on its own: its opening move when it won the coin toss,
  // or a retry after Go was unreachable. 409 if it isn't the bot's turn.
  router.post('/:id/bot-turn', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req);
      const current = toClientSnapshot(row.id, row.version, row.state);
      if (row.state.ended) throw new HttpError(410, { error: 'game_over', state: current });
      if (row.state.currentPlayer !== 2) throw new HttpError(409, { error: 'not_bots_turn', state: current });

      let final;
      try {
        // Already being worked out since it became his turn, usually.
        final = await (takeHeadStart(row.id, row.version) ?? botReply(row.state));
      } catch (err) {
        if (err instanceof BotUnavailableError || err instanceof DrawbacksUnavailableError) {
          console.error(`Game ${row.id}: bot pending -`, err.message);
          throw new HttpError(503, { error: 'bot_unavailable', state: current });
        }
        throw err;
      }
      assertTileConservation(final);
      const newVersion = await saveGame(pool, row.id, row.version, final);
      if (newVersion === null) {
        const fresh = await loadGame(pool, row.id);
        throw new HttpError(409, { error: 'version_conflict', state: toClientSnapshot(fresh.id, fresh.version, fresh.state) });
      }
      archiveIfEnded(row, row.state, final);
      res.json({ bot: summarizeBotMove(row.state, final), state: toClientSnapshot(row.id, newVersion, final) });
    } catch (err) {
      next(err);
    }
  });

  // Errors: known ones carry their own status/body; anything else is logged
  // here and answered with a request id only - no internals leak.
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    if (err.type === 'entity.too.large' || err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const requestId = crypto.randomUUID();
    console.error(`[games ${requestId}]`, err);
    res.status(500).json({ error: 'internal_error', requestId });
  });

  return router;
}
