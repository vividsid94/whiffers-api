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
//   POST /games/:id/decide          BS: accept or challenge Wally's face-down play
//
// A move response is { human, afterHuman, bot, state }: afterHuman is the
// snapshot right after the human's move, so the client can show it before
// staging the bot's reply; bot is null (game ended), { status: 'done', ... }
// or { status: 'pending' } (Go unreachable - retry with /bot-turn; never a pass),
// or { status: 'deferred' } (the client sent deferBot: true and will call
// /bot-turn itself, so the human's move is answered without waiting on Wally).
//
// Coach games (coach.js): play / exchange / pass wait for Wally's check, and
// may answer { coach: { stopped: true }, state } instead - nothing was played
// yet. Send the same move again to let it stand, or:
//   POST /games/:id/mulligan        take it back, for a hint -> { state }

import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import {
  createState, applyHumanPlay, applyExchange, applyPass, applyResign,
  assertTileConservation, MoveError,
} from './engine.js';
import { shownScores, toClientSnapshot } from './view.js';
import { runBotTurn, summarizeBotMove, BotUnavailableError } from './bot.js';
import { botReply } from './botReply.js';
import { applyHumanInchPlay, applyHumanInchExchange } from './inch.js';
import { createBsState, applyBsPlay, resolveBs, assertNoPending, BS_DECISIONS } from './bs.js';
import { MAX_ACTIVE_GAMES, maxGamesFor, tooManyGames } from './slots.js';
import { timeLeft as mpTimeLeft } from '../mp/clock.js';
import { classicDeal, dailyDeal, isDailyAvailable, isPlayableDailyDate } from './daily.js';
import { isValidWord, SUPPORTED_GAME_LEXICONS } from './dictionary.js';
import { insertGame, loadGame, saveGame, markGameCheese, findActiveGamesForUser, findActiveDailiesForUser, findUnfinishedDaily } from './repo.js';
import { markCheese } from './cheese.js';
import { archiveBotGame } from './abandoned.js';
import { parseClockSettings, newBotClock, isOutOfTime, settleClock, endOnTime, botClockView } from './botClock.js';
import { getRequestUser, publicUser } from '../auth/mount.js';
import { isAuthOrigin } from '../auth/auth.js';
import { OPPONENTS, DEFAULT_OPPONENT_ID } from '../rules/opponents.js';
import { nextSeries } from './series.js';
import { newCoach, checkMove, useMulligan, stopOf, moveKey, recordVerdict, gradeLater, addLateVerdicts, allVerdicts, isCoachThinking } from './coach.js';
import { DAILY, tierFor } from '../engine/gates.js';
import { createMemoryUsage } from '../engine/usage.js';
import { hasPlus } from '../auth/plan.js';
import {
  createDrawbackState, applyOpeningDeal, prepareHumanTurn, applyHumanDrawbackPlay, applyHumanDrawbackExchange,
  afterDrawbackMove, DrawbacksUnavailableError, DRAWBACK_IDS, canFace,
} from './drawbacks.js';

const MODES = ['classic', 'daily', 'drawbacks', 'inch', 'bs'];
const OPPONENT_IDS = OPPONENTS.map(o => o.id);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MOVE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// The live site and its subdomains (www., staging.), Railway-hosted builds
// and local dev by default; ALLOWED_ORIGINS (comma-separated) adds more. CORS
// isn't the lock - the token is - it just keeps other sites from driving games
// in a visitor's tab.
const extraOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
export function isAllowedOrigin(origin) {
  if (!origin) return true; // same-origin, curl, server-to-server
  if (extraOrigins.includes(origin)) return true;
  return /^https:\/\/([a-z0-9-]+\.)?(whiffers\.io|whiffers230\.com|tileturnover\.com)$/.test(origin)
    || /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/.test(origin)
    || /^http:\/\/localhost:\d+$/.test(origin);
}

export const hashToken = (token) => crypto.createHash('sha256').update(token).digest();

// Also used by Daily Starter's routes (mini/routes.js), like the parsers below.
export class HttpError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

export function bad(reason) {
  return new HttpError(400, { error: 'invalid_request', reason });
}

// size: the board's width.
export function parseTiles(raw, size = 15) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 tiles');
  return raw.map((t) => {
    if (!t || typeof t !== 'object') throw bad('bad tile');
    const { row, col, letter, isBlank, value } = t;
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= size || col < 0 || col >= size) throw bad('tile off the board');
    if (typeof letter !== 'string' || !/^[A-Z]$/.test(letter)) throw bad('tile letter must be A-Z');
    if (isBlank !== undefined && typeof isBlank !== 'boolean') throw bad('isBlank must be true/false');
    // Decay: which copy of the letter was played (drawbacks.js chooseCopies).
    if (value !== undefined && !Number.isInteger(value)) throw bad('tile value must be a whole number');
    return { row, col, letter, isBlank: !!isBlank, ...(value === undefined ? {} : { value }) };
  });
}

export function parseExchangeLetters(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 letters');
  return raw.map((t) => {
    if (typeof t !== 'string' || !/^[A-Z?]$/.test(t)) throw bad('exchange tiles must be A-Z or ?');
    return t;
  });
}

export function parseMoveMeta(body) {
  const { clientMoveId, expectedVersion } = body ?? {};
  if (typeof clientMoveId !== 'string' || !MOVE_ID_RE.test(clientMoveId)) throw bad('clientMoveId required');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw bad('expectedVersion required');
  return { clientMoveId, expectedVersion };
}

// Whether the request holds the game's token (compared in constant time).
export function tokenOpens(req, row) {
  const token = req.get('X-Game-Token') ?? req.body?.token;
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return false;
  const given = hashToken(token);
  return row.token_hash.length === given.length && crypto.timingSafeEqual(row.token_hash, given);
}

// Loads the game and checks it's yours: the game's token (checked in
// constant time), or - for a signed-in player's own game - your sign-in, so
// you can pick it back up on any device ("Your games"). Missing game and
// not yours are deliberately the same 404. The token comes in the
// X-Game-Token header or, for "simple" requests, as body.token.
// signedIn: () => Promise<{ userId } | null>.
async function loadOwnedGame(pool, req, signedIn, id = req.params.id) {
  const notFound = () => new HttpError(404, { error: 'game_not_found' });
  if (!UUID_RE.test(id)) throw notFound();
  const row = await loadGame(pool, id);
  if (!row) throw notFound();
  if (tokenOpens(req, row)) return row;
  if (row.user_id) {
    const player = await signedIn();
    if (player && player.userId === row.user_id) return row;
  }
  throw notFound();
}

// A rematch's settings, from the finished game.
function rematchSettings(prev) {
  const clock = prev.clock;
  return {
    mode: prev.mode,
    lexicon: prev.lexicon,
    opponentId: prev.opponentId,
    minutes: clock ? Math.round(clock.initialMs / 60000) : undefined,
    overtimeMinutes: clock ? Math.round(clock.overtimeMs / 60000) : undefined,
    offRecord: !!prev.offRecord,
    coach: !!prev.coach?.on,
    drawbackIds: undefined,
  };
}

// How many games a signed-in player may have going at once, bot and friend
// games together (games/slots.js).
export { MAX_ACTIVE_GAMES };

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
  const picks = { player: pick(raw.player), wally: pick(raw.wally) };
  if (!canFace(picks.player, picks.wally)) throw bad("Those two drawbacks can't face each other");
  return picks;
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
  // BS: your play is face down or just decided - the snapshot's bs field
  // says which; there may be no entry of yours yet.
  if (state.mode === 'bs') return { type: 'bs' };
  const entry = [...state.history].reverse().find(h => h.player === 1);
  return {
    type: entry.type,
    words: entry.words,
    score: entry.score,
    total: entry.total,
    placed: entry.placed,
    isBingo: !!entry.isBingo,
    ...(entry.inchRank !== undefined ? { inchRank: entry.inchRank } : {}),
  };
}

// opts.auth: Better Auth (or null) - a signed-in player's games are recorded
// against their account. opts.archive: where finished games with a
// signed-in player are saved (games/archive.js).
// A friend game (or your open invite) as "Your games" lists it, from your
// seat: the same shape as a bot game's item, with the friend's name.
function friendGameItem(g, userId, now) {
  const seat = g.seats[1]?.userId === userId ? 1 : 2;
  const opp = seat === 1 ? 2 : 1;
  const mode = g.settings?.mode === 'drawbacks' ? 'drawbacks' : 'classic';
  if (g.status === 'waiting') {
    return { kind: 'invite', gameId: g.id, mode, code: g.code, expiresAt: g.expiresAt, yourTurn: false };
  }
  const yourTurn = g.state.currentPlayer === seat;
  const shown = shownScores(g.state, seat);
  return {
    kind: 'mp',
    gameId: g.id,
    mode,
    opponentName: g.seats[opp]?.name ?? 'Friend',
    yourScore: shown.mine,
    theirScore: shown.theirs,
    yourTurn,
    moves: g.state.history?.length ?? 0,
    cheesed: !!g.state.cheese?.[seat],
    offRecord: !!g.state.offRecord,
    clock: {
      player1Ms: mpTimeLeft(g.clock, seat, g.state.currentPlayer, now),
      initialMs: g.clock.initialMs,
      overtimeMs: g.clock.overtimeMs,
      running: yourTurn && g.clock.turnStartedAt != null,
      serverNow: now,
    },
  };
}

// opts.slots (games/slots.js): counts friend games too, for the 3-game cap
// and "Your games". Without it only bot games count.
// opts.usage (engine/usage.js): counts the day's Coach games.
export function createGamesRouter(pool, { auth = null, archive = null, slots = null, usage = createMemoryUsage() } = {}) {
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
      return { userId: user.id, userName: publicUser(user).username || user.name || 'Player', maxGames: maxGamesFor(user), user };
    } catch {
      return null;
    }
  }

  // A game that just ended, with a signed-in player: save it to their
  // account. Never holds up the answer to the player.
  function archiveIfEnded(row, before, after) {
    if (before.ended) return;
    archiveBotGame(archive, row, after);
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

  // You ran out of time while it was your turn (games/botClock.js): end the
  // game as a timeout, save it, and return the new row values.
  async function endOnTimeAndSave(row) {
    const ended = addLateVerdicts(row.id, endOnTime(row.state, Date.now()));
    const version = await saveGame(pool, row.id, row.version, ended);
    if (version === null) {
      const fresh = await loadGame(pool, row.id);
      return { version: fresh.version, state: fresh.state };
    }
    archiveIfEnded(row, row.state, ended);
    return { version, state: ended };
  }

  // A signed-in player's games still going, oldest first. Any that ran out
  // of time are ended (and saved) on the way, so they're never listed or
  // counted.
  async function activeGamesFor(userId, find = findActiveGamesForUser) {
    const now = Date.now();
    const rows = await find(pool, userId);
    const going = [];
    for (const row of rows) {
      if (row.state.ended) continue;
      if (!isCoachThinking(row.id) && isOutOfTime(row.state, now)) { await endOnTimeAndSave(row); continue; }
      going.push(row);
    }
    return going;
  }

  // Whether they've already finished a day's Daily, so this one won't be on
  // the leaderboard. Only for the line on the end screen: never stops a game.
  async function finishedDailyBefore(userId, date) {
    try {
      return (await archive?.dailiesBetween(date, date) ?? []).some((g) => g.userId === userId);
    } catch (err) {
      console.error('Checking for an earlier Daily failed:', err.message);
      return false;
    }
  }

  const createLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
  const moveLimiter = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false });

  // "Your games": a signed-in player's games still going - against a bot
  // (opened by sign-in, no token needed) and with friends (kind 'mp', opened
  // at /play?mp=; kind 'invite': your open invite, holding a slot). 401
  // signed out.
  router.get('/mine', moveLimiter, async (req, res, next) => {
    try {
      const player = await signedInPlayer(req);
      if (!player) throw new HttpError(401, { error: 'sign_in_required' });
      const now = Date.now();
      const item = (row) => ({
        kind: 'bot',
        gameId: row.id,
        mode: row.mode,
        opponentId: row.opponent_id,
        version: row.version,
        yourScore: shownScores(row.state, 1).mine,
        theirScore: shownScores(row.state, 1).theirs,
        yourTurn: row.state.currentPlayer === 1,
        moves: row.state.history?.length ?? 0,
        cheesed: !!row.state.cheese?.[1],
        offRecord: !!row.state.offRecord,
        clock: botClockView(row.state, now),
        ...(row.mode === 'daily' ? { dailyDate: row.state.dailyDate } : {}),
      });
      const bots = (await activeGamesFor(player.userId)).map(item);
      // Apart from games: they don't count towards max.
      const dailies = (await activeGamesFor(player.userId, findActiveDailiesForUser)).map(item);
      const friends = slots ? (await slots.friendGames(player.userId)).map((g) => friendGameItem(g, player.userId, now)) : [];
      const { coach: coachToday = 0, coachCsw: coachCswToday = 0 } = await usage.used(player.userId).catch(() => ({}));
      res.json({ games: [...bots, ...friends], dailies, max: player.maxGames, coachToday, coachCswToday, plus: hasPlus(player.user) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', createLimiter, async (req, res, next) => {
    let coachCount = 'coach';
    let coachTaken = null; // whose Coach game to give back if this fails
    try {
      // A rematch (rematchOf: a finished game of yours, opened by its token
      // or your sign-in): same mode, opponent, dictionary, clock and Off the
      // record as that game, whatever the body says, and the series carries
      // on (games/series.js). Never the Daily.
      let prev = null;
      if (req.body?.rematchOf != null) {
        prev = await loadOwnedGame(pool, req, () => signedInPlayer(req), String(req.body.rematchOf));
        if (!prev.state.ended) throw new HttpError(409, { error: 'not_ended' });
        if (prev.state.mode === 'daily') throw bad('the Daily has no rematch');
        req.body = { ...req.body, ...rematchSettings(prev.state) };
      }
      const { mode, lexicon = 'NWL23', opponentId = DEFAULT_OPPONENT_ID, dailyDate } = req.body ?? {};
      if (!MODES.includes(mode)) throw bad('mode must be classic, daily, drawbacks, inch or bs');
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
      if (mode === 'drawbacks' || mode === 'inch') opponent = DEFAULT_OPPONENT_ID; // Drawbacks and Inch are always against Wally (for now)
      // BS: Wally or one of the bluffers; the bluffers play nothing else.
      const bsOnly = OPPONENTS.find(o => o.id === opponent)?.bsOnly;
      if (mode === 'bs' && !bsOnly) opponent = DEFAULT_OPPONENT_ID;
      if (mode !== 'bs' && bsOnly) throw bad('that opponent only plays BS');
      const clockSettings = parseClockSettings(req.body);
      if (!clockSettings) throw bad('minutes must be 1-60 and overtimeMinutes 0-3');

      // Signed in: at most 3 (Whiffers+: 10) going at once, friend games
      // included (the Daily doesn't count). Guests can't come back to a
      // game, so no cap.
      const player = await signedInPlayer(req);
      if (player && mode !== 'daily') {
        const going = (await activeGamesFor(player.userId)).length + (slots ? (await slots.friendGames(player.userId)).length : 0);
        if (going >= player.maxGames) throw new HttpError(409, tooManyGames(player.maxGames));
      }

      // Your Daily for this day is still going: back to that one. Your first
      // finished game is the one on the leaderboard, so a second can't be
      // finished ahead of it. One that ran out of time ends here instead.
      // No token: it opens by your sign-in.
      if (player && mode === 'daily') {
        for (let row; (row = await findUnfinishedDaily(pool, player.userId, date));) {
          if (isOutOfTime(row.state, Date.now()) && (await endOnTimeAndSave(row)).state.ended) continue;
          return res.json({ gameId: row.id, state: toClientSnapshot(row.id, row.version, row.state) });
        }
      }

      // Coach: Classic against a bot, signed in, and counted per day. A
      // rematch past the day's allowance just goes ahead without him.
      let coached = req.body?.coach === true;
      if (coached && mode !== 'classic') throw bad('Coach is for Classic games');
      if (coached && !player) throw new HttpError(401, { error: 'sign_in_required' });
      if (coached) {
        const tier = tierFor(player.user, { lexicon });
        const limit = DAILY.coach[tier];
        // Whiffers+ on CSW gets the free allowance, counted apart so the
        // day's NWL games don't use it up.
        if (tier === 'free' && hasPlus(player.user)) coachCount = 'coachCsw';
        if ((await usage.take(player.userId, coachCount, limit)) != null) coachTaken = player.userId;
        else if (prev) coached = false;
        else {
          // Collins has the same allowance with Whiffers+.
          const csw = tierFor({ plan: 'plus', planUntil: null }, { lexicon }) === 'free';
          const upgrade = !hasPlus(player.user) && !csw;
          throw new HttpError(429, {
            error: 'daily_limit',
            gate: 'coach',
            limit,
            upgrade,
            reason: upgrade ? "You've used today's free Coach game. Whiffers+ has no daily limit." : "That's all the Coach games for today. More tomorrow.",
          });
        }
      }

      let state = createState({ mode, lexicon, opponentId: opponent, dailyDate: date, ...deal });
      if (player && mode === 'daily') state.replay = await finishedDailyBefore(player.userId, date);
      if (coached) state.coach = newCoach();
      // Your clock, kept here (games/botClock.js). If Wally moves first it
      // starts when his move is saved.
      state.clock = newBotClock(clockSettings, Date.now());
      // Off the record: kept out of profile stats, and in its own list on
      // profiles (archive.js). Lookups don't show a cheese - see cheese.js.
      if (mode !== 'daily' && req.body?.offRecord === true) state.offRecord = true;
      if (prev) state.series = nextSeries(prev.id, prev.state);
      if (mode === 'bs') state.bs = createBsState();
      if (mode === 'drawbacks') {
        state.drawbacks = createDrawbackState(picks);
        state = applyOpeningDeal(state);
        state = await prepareHumanTurn(state);
      }
      assertTileConservation(state);
      const id = crypto.randomUUID();
      const token = crypto.randomBytes(32).toString('base64url');
      await insertGame(pool, { id, tokenHash: hashToken(token), mode, lexicon, opponentId: opponent, dailyDate: date, state, userId: player?.userId, userName: player?.userName });
      coachTaken = null;
      startBotEarly(id, 0, state);
      res.status(201).json({ gameId: id, token, state: toClientSnapshot(id, 0, state) });
    } catch (err) {
      if (coachTaken) await usage.giveBack(coachTaken, coachCount).catch(() => {});
      next(err);
    }
  });

  // The game as it is now. GET with the X-Game-Token header, or POST
  // /:id/load with the token in the body (a "simple" request).
  const loadRoute = async (req, res, next) => {
    try {
      let row = await loadOwnedGame(pool, req, () => signedInPlayer(req));
      if (!isCoachThinking(row.id) && isOutOfTime(row.state, Date.now())) row = { ...row, ...(await endOnTimeAndSave(row)) };
      res.json({ state: toClientSnapshot(row.id, row.version, row.state) });
    } catch (err) {
      next(err);
    }
  };
  router.get('/:id', moveLimiter, loadRoute);
  router.post('/:id/load', moveLimiter, loadRoute);

  // Shared body of play / exchange / pass: apply the human move, let the
  // bot reply (if Go answers in time), save once, answer.
  // coachMove: the move as coach.js grades it (Classic's three moves).
  async function humanMove(req, res, applyHuman, coachMove = null) {
    const arrivedAt = Date.now();
    const meta = parseMoveMeta(req.body);
    const row = await loadOwnedGame(pool, req, () => signedInPlayer(req));

    // A retry of a move that already landed (response lost on the way back):
    // answer with what was sent, refreshed to the current state.
    if (row.last_client_move_id === meta.clientMoveId && row.last_response) {
      return res.json({ ...row.last_response, state: toClientSnapshot(row.id, row.version, row.state) });
    }
    // Your time ran out before this move arrived: it's a loss on time.
    if (isOutOfTime(row.state, arrivedAt)) {
      const timedOut = await endOnTimeAndSave(row);
      throw new HttpError(410, { error: 'game_over', state: toClientSnapshot(row.id, timedOut.version, timedOut.state) });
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
      // Drawbacks and Inch need Go to judge or rank your move.
      if (err instanceof DrawbacksUnavailableError || err instanceof BotUnavailableError) {
        console.error(`Game ${row.id}: move generator unavailable -`, err.message);
        throw unavailable(current);
      }
      throw err;
    }
    assertTileConservation(afterHuman);

    // Coach: he looks at the move before it's final. Your clock stopped when
    // it arrived.
    const coached = !!row.state.coach?.on && !!coachMove;
    let checkLater = false;
    if (coached) {
      // He's waiting on an answer about another move.
      const waiting = stopOf(row.state);
      if (waiting && waiting.key !== moveKey(coachMove)) throw new HttpError(409, { error: 'coach_waiting', state: current });
      const check = await checkMove(row.id, row.state, coachMove);
      if (check.stop) {
        let back = check.stop;
        // Charged for the time you took; your clock starts again now.
        back = settleClock(row.state, back, arrivedAt);
        back.clock = { ...back.clock, turnStartedAt: Date.now() };
        const version = row.version + 1;
        const body = { coach: { stopped: true }, state: toClientSnapshot(row.id, version, back) };
        if ((await saveGame(pool, row.id, row.version, back, { clientMoveId: meta.clientMoveId, response: body })) === null) return answerSaved(row.id, meta, res);
        return res.json(body);
      }
      checkLater = check.verdict === 'later';
      afterHuman = recordVerdict(row.state, afterHuman, checkLater ? null : check.verdict);
      afterHuman = addLateVerdicts(row.id, afterHuman);
      if (afterHuman.ended) {
        if (checkLater) { gradeLater(row.id, row.state, coachMove); checkLater = false; }
        afterHuman = await allVerdicts(row.id, afterHuman);
      }
    }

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
    // Your clock: charged for this move; if Wally already replied, your next
    // turn starts now (games/botClock.js).
    // A coached move is charged up to when it arrived, not his thinking.
    const now = coached ? arrivedAt : Date.now();
    afterHuman = settleClock(row.state, afterHuman, now);
    final = settleClock(row.state, final, now);
    if (coached && !final.ended && final.currentPlayer === 1) final = { ...final, clock: { ...final.clock, turnStartedAt: Date.now() } };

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
    if (saved === null) return answerSaved(row.id, meta, res);
    if (checkLater) gradeLater(row.id, row.state, coachMove);
    archiveIfEnded(row, row.state, final);
    if (bot?.status === 'deferred') startBotEarly(row.id, newVersion, final);
    res.json(body);
  }

  // Something else was saved first: this same move sent twice (answer with
  // what the first one got), or the game moved on elsewhere.
  async function answerSaved(id, meta, res) {
    const fresh = await loadGame(pool, id);
    const state = toClientSnapshot(fresh.id, fresh.version, fresh.state);
    if (fresh.last_client_move_id === meta.clientMoveId && fresh.last_response) return res.json({ ...fresh.last_response, state });
    throw new HttpError(409, { error: 'version_conflict', state });
  }

  router.post('/:id/play', moveLimiter, async (req, res, next) => {
    try {
      const tiles = parseTiles(req.body?.tiles);
      await humanMove(req, res, (state) => {
        const isValid = (w) => isValidWord(state.lexicon, w);
        if (state.mode === 'drawbacks') return applyHumanDrawbackPlay(state, tiles, isValid);
        if (state.mode === 'inch') return applyHumanInchPlay(state, tiles, isValid);
        if (state.mode === 'bs') return applyBsPlay(state, 1, tiles, req.body?.claim, isValid);
        return applyHumanPlay(state, tiles, isValid);
      }, { tiles });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/exchange', moveLimiter, async (req, res, next) => {
    try {
      const letters = parseExchangeLetters(req.body?.tiles);
      await humanMove(req, res, (state) => {
        if (state.mode === 'drawbacks') return applyHumanDrawbackExchange(state, letters);
        if (state.mode === 'inch') return applyHumanInchExchange(state, letters);
        if (state.mode === 'bs') assertNoPending(state);
        return applyExchange(state, 1, letters);
      }, { exchange: letters });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/pass', moveLimiter, async (req, res, next) => {
    try {
      await humanMove(req, res, (state) => {
        if (state.mode === 'bs') assertNoPending(state);
        return applyPass(state, 1);
      }, {});
    } catch (err) {
      next(err);
    }
  });

  // Coach: spend a mulligan on the move he stopped. Asked twice (a lost
  // answer), the second one finds nothing to spend and gets the state as is.
  router.post('/:id/mulligan', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req, () => signedInPlayer(req));
      if (!row.state.coach?.on) throw bad('not a Coach game');
      if (isOutOfTime(row.state, Date.now())) {
        const timedOut = await endOnTimeAndSave(row);
        throw new HttpError(410, { error: 'game_over', state: toClientSnapshot(row.id, timedOut.version, timedOut.state) });
      }
      const spent = row.state.ended ? null : useMulligan(row.state);
      if (!spent) return res.json({ state: toClientSnapshot(row.id, row.version, row.state) });
      const version = await saveGame(pool, row.id, row.version, spent);
      if (version === null) return await answerSaved(row.id, {}, res);
      res.json({ state: toClientSnapshot(row.id, version, spent) });
    } catch (err) {
      next(err);
    }
  });

  // BS: accept or challenge Wally's face-down play. If your challenge was
  // wrong you lose your turn, so Wally plays again straight away.
  router.post('/:id/decide', moveLimiter, async (req, res, next) => {
    try {
      const decision = req.body?.decision;
      if (!BS_DECISIONS.includes(decision)) throw bad('decision must be accept or challenge');
      await humanMove(req, res, (state) => {
        if (state.mode !== 'bs') throw new MoveError('invalid_move', 'Only BS games have face-down plays');
        return resolveBs(state, 1, decision);
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/resign', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req, () => signedInPlayer(req));
      // Out of time (the browser saying so, or the server's own clock): a
      // loss on time, with the server's overtime penalty.
      if (row.state.clock && !row.state.ended && row.state.currentPlayer === 1
        && (req.body?.reason === 'timeout' || isOutOfTime(row.state, Date.now()))) {
        const timedOut = await endOnTimeAndSave(row);
        return res.json({ state: toClientSnapshot(row.id, timedOut.version, timedOut.state) });
      }
      let ended;
      try {
        ended = applyResign(row.state);
      } catch (err) {
        if (err instanceof MoveError) throw moveErrorToHttp(err, toClientSnapshot(row.id, row.version, row.state));
        throw err;
      }
      // reason 'timeout': the player's clock ran out (the browser runs the
      // clock in games against a bot) - recorded as a loss on time.
      // reason 'abandoned': they started another game mid-game - "Left the
      // game" (games/abandoned.js).
      if (req.body?.reason === 'timeout') ended = { ...ended, endReason: 'timeout' };
      if (req.body?.reason === 'abandoned') ended = { ...ended, endReason: 'abandoned' };
      ended = settleClock(row.state, ended, Date.now());
      ended = await allVerdicts(row.id, ended);
      const newVersion = await saveGame(pool, row.id, row.version, ended);
      if (newVersion === null) throw new HttpError(409, { error: 'version_conflict' });
      archiveIfEnded(row, row.state, ended);
      res.json({ state: toClientSnapshot(row.id, newVersion, ended) });
    } catch (err) {
      next(err);
    }
  });

  // You opened help mid-game (Word Lookup, Ask Wally, Analysis):
  // the game is cheese. Nothing happens once it's over.
  router.post('/:id/cheese', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req, () => signedInPlayer(req));
      if (markCheese(row.state, 1) === row.state) return res.json({ cheese: !!row.state.cheese?.[1] });
      // No version bump - see markGameCheese.
      res.json({ cheese: await markGameCheese(pool, row.id) });
    } catch (err) {
      next(err);
    }
  });

  // The bot's turn on its own: its opening move when it won the coin toss,
  // or a retry after Go was unreachable. 409 if it isn't the bot's turn.
  router.post('/:id/bot-turn', moveLimiter, async (req, res, next) => {
    try {
      const row = await loadOwnedGame(pool, req, () => signedInPlayer(req));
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
      final = settleClock(row.state, final, Date.now()); // your turn starts now
      // Coach: checks that ran behind the game.
      final = final.ended ? await allVerdicts(row.id, final) : addLateVerdicts(row.id, final);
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
