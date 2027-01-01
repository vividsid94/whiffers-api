// HTTP API for multiplayer games (MULTIPLAYER_PLAN.md), mounted at /mp.
//
//   POST /mp/invites                 create an invite        { settings, guestName? }
//   GET  /mp/invites/:code           the join page's info (public)
//   POST /mp/invites/:code/join      take the free seat      { guestName? }
//   GET  /mp/games/:id               your seat's view (resume / resync)
//   POST /mp/games/:id/cancel        creator cancels a waiting invite
//   POST /mp/games/:id/play          { tiles, clientMoveId }
//   POST /mp/games/:id/exchange      { tiles: letters, clientMoveId }
//   POST /mp/games/:id/pass          { clientMoveId }
//   POST /mp/games/:id/resign
//   POST /mp/games/:id/rematch       ask for a rematch; both asking starts it
//
// Direct challenges (challenges.js) - signed-in players only:
//   GET  /mp/people                  people you've played: online? challengeable?
//   GET  /mp/social                  your settings { showOnline, allowChallenges, blocked }
//   POST /mp/social                  change them   { showOnline?, allowChallenges? }
//   POST /mp/social/block            { username, blocked }
//   GET  /mp/challenges              { incoming, outgoing } (after a reload)
//   POST /mp/challenges              { username, settings } challenge someone
//   POST /mp/challenges/:id/accept   starts the game -> { gameId }
//   POST /mp/challenges/:id/decline
//   POST /mp/challenges/:id/cancel   (the challenger)
//
// Friends (auth/friends.js) - signed-in players only:
//   GET  /mp/friends                 { friends, incoming, outgoing }
//   GET  /mp/friends/:username       { relation: 'none'|'sent'|'received'|'friends' }
//   POST /mp/friends/request         { username } -> { relation }
//   POST /mp/friends/accept          { username } -> { relation }
//   POST /mp/friends/remove          { username }  (decline, cancel or unfriend)
//
// Who you are: the seat token you got when creating/joining (X-Seat-Token
// header), or - for signed-in players - your session, so you can pick a game
// back up on another device. Signed-in players play as their username;
// guests type a name, which can't be someone's username.
//
// Every change is pushed to both players over the socket (hub.js), and the
// server ends a game the moment the player to move runs out of time.

import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { MoveError } from '../games/engine.js';
import { DrawbacksUnavailableError } from '../games/drawbacks.js';
import { BotUnavailableError } from '../games/go.js';
import { getRequestUser, publicUser } from '../auth/mount.js';
import { isAuthOrigin } from '../auth/auth.js';
import {
  GameRuleError, GUEST_NAME_PATTERN, parseSettings, createInvite, joinInvite, cancelInvite, seatFor, applyMove, resign,
  requestRematch, checkTimeout, inviteView, seatView, claimAbandoned,
} from './game.js';
import { flagTime } from './clock.js';
import { createHub } from './hub.js';
import { saveFinished, GUEST_NAME } from '../games/archive.js';
import { markCheese } from '../games/cheese.js';
import { readSocial, writeSocial, readIdentity, CHALLENGES_FROM, REQUESTS_FROM } from '../auth/userData.js';
import { friendshipOf, friendshipsFor, relation, requestFriend, acceptFriend, declineFriend, removeFriendship } from '../auth/friends.js';
import { tooManyGames } from '../games/slots.js';
import { createChallengeBook, challengeView, opponentsOf, peopleFor, visibleStatus, mayChallenge } from './challenges.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE_RE = /^[A-Z0-9]{8}$/;
const MOVE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TIMER_MS = 2 ** 31 - 1;

class HttpError extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}
const bad = (reason) => new HttpError(400, { error: 'invalid_request', reason });

function parseTiles(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 tiles');
  return raw.map((t) => {
    if (!t || typeof t !== 'object') throw bad('bad tile');
    const { row, col, letter, isBlank, value } = t;
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row > 14 || col < 0 || col > 14) throw bad('tile off the board');
    if (typeof letter !== 'string' || !/^[A-Z]$/.test(letter)) throw bad('tile letter must be A-Z');
    // Decay: which copy of the letter was played (drawbacks.js chooseCopies).
    if (value !== undefined && !Number.isInteger(value)) throw bad('tile value must be a whole number');
    return { row, col, letter, isBlank: !!isBlank, ...(value === undefined ? {} : { value }) };
  });
}

function parseLetters(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) throw bad('tiles must be 1-7 letters');
  return raw.map((t) => {
    if (typeof t !== 'string' || !/^[A-Z?]$/.test(t)) throw bad('exchange tiles must be A-Z or ?');
    return t;
  });
}

function moveIdOf(body) {
  const id = body?.clientMoveId;
  if (typeof id !== 'string' || !MOVE_ID_RE.test(id)) throw bad('clientMoveId required');
  return id;
}

/**
 * @param {object} opts
 * @param {object} opts.store            mp/store.js store
 * @param {object|null} opts.auth        Better Auth instance, or null (guests only)
 * @param {(origin) => boolean} opts.isAllowedOrigin  which sites may use this API
 * @param {object|null} [opts.archive]  where finished games with a signed-in player are saved (games/archive.js)
 * @param {() => number} [opts.now]
 */
// rateLimits: false turns the per-address limits off (tests that play whole
// games quickly from one address).
// slots: games/slots.js - friend games share the game cap (3, or 10 with Whiffers+) with bot games
// (an open invite holds a slot too). Guests have no cap.
export function createMultiplayer({ store, auth, isAllowedOrigin, archive = null, now = Date.now, rateLimits = true, slots = null }) {
  const router = express.Router();
  const isFull = async (userId) => !!(slots && userId) && slots.isFull(userId);
  const assertRoom = async (userId) => { if (await isFull(userId)) throw new HttpError(409, tooManyGames(slots.maxFor ? await slots.maxFor(userId) : undefined)); };
  const theyAreFull = () => new HttpError(409, { error: 'opponent_full', reason: 'They already have as many games going as they can' });
  const hub = createHub({ store, auth, isAllowedOrigin, now, onStatusChange: (userId) => tellPeopleOf(userId) });
  // Someone came online or went offline (or hid themselves): everyone whose
  // people list has them - friends and people they've played - is told to
  // fetch it again, so "online" dots change without waiting for a poll.
  // Hidden players (showOnline off) always look offline, so coming and going
  // tells nobody anything.
  async function tellPeopleOf(userId, { force = false } = {}) {
    try {
      if (!force && !(await readSocial(auth, userId)).showOnline) return;
      const ids = new Set((await opponentsOf(archive, userId)).map((p) => p.userId));
      for (const f of await friendshipsFor(auth, userId)) if (f.relation === 'friends') ids.add(f.otherId);
      for (const id of ids) hub.sendToUser(id, { type: 'people' });
    } catch (err) {
      console.error('[mp] people update failed:', err.message);
    }
  }
  const timers = new Map();
  // Direct challenges: an unanswered one tells both sides it's over.
  const book = createChallengeBook({
    now,
    onExpire: (c) => {
      hub.sendToUser(c.fromId, { type: 'challenge-ended', id: c.id, reason: 'unavailable' });
      hub.sendToUser(c.toId, { type: 'challenge-cancelled', id: c.id });
    },
  });

  // One operation per game at a time (moves, timeouts, rematch), so the
  // compare-and-swap save only ever loses to another process, never to us.
  const locks = new Map();
  function locked(gameId, fn) {
    const prev = locks.get(gameId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    locks.set(gameId, tail);
    tail.then(() => { if (locks.get(gameId) === tail) locks.delete(gameId); });
    return run;
  }

  // The server's own timeout: fires when the player to move runs out.
  function schedule(game) {
    clearTimeout(timers.get(game.id));
    timers.delete(game.id);
    if (game.status !== 'active' || !game.clock?.turnStartedAt) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, flagTime(game.clock, game.state.currentPlayer) - now() + 50));
    const timer = setTimeout(() => {
      locked(game.id, async () => {
        const fresh = await store.get(game.id);
        if (!fresh) return;
        const ended = checkTimeout(fresh, now());
        if (!ended) return schedule(fresh);
        await saveAndPush(ended, fresh.version);
      }).catch((err) => console.error(`[mp ${game.id}] timeout check failed:`, err.message));
    }, delay);
    timer.unref?.();
    timers.set(game.id, timer);
  }

  async function saveAndPush(game, expectedVersion) {
    const version = await store.save(game, expectedVersion);
    if (version === null) throw new HttpError(409, { error: 'version_conflict' });
    const saved = { ...game, version };
    schedule(saved);
    hub.broadcast(saved);
    if (saved.status === 'ended') archiveGame(saved);
    return saved;
  }

  // A finished game with at least one signed-in player is saved to each
  // signed-in player's account. Guests are always stored as "Guest", never
  // the name they typed. Saving the same game again (e.g. when a rematch is
  // asked for) is a no-op.
  function archiveGame(game) {
    const seat = (s) => (s ? { userId: s.userId ?? null, name: s.guest ? GUEST_NAME : s.name, guest: !!s.guest, botId: null } : null);
    saveFinished(archive, {
      id: game.id,
      source: 'mp',
      mode: game.settings.mode,
      lexicon: game.settings.lexicon,
      dailyDate: null,
      seats: { 1: seat(game.seats[1]), 2: seat(game.seats[2]) },
      settings: game.settings,
      state: game.state,
      endedAt: now(),
    });
  }

  // Re-arms timeouts after a restart (and ends any game that ran out while
  // the server was down).
  async function resumeTimers() {
    for (const game of await store.listActive()) schedule(game);
  }

  // --- Who's asking --------------------------------------------------------

  // A sign-in cookie only counts from the Whiffers sites: without a
  // preflight ("simple" requests), any site could make the browser send one
  // along, so a request from anywhere else is treated as signed out.
  async function signedInUser(req) {
    if (!auth) return null;
    const origin = req.get('Origin');
    if (origin && !isAuthOrigin(origin)) return null;
    try { return await getRequestUser(auth, req); } catch { return null; }
  }
  // A seat's key: the X-Seat-Token header, or body.token.
  const seatTokenOf = (req) => req.get('X-Seat-Token') ?? (typeof req.body?.token === 'string' ? req.body.token : undefined);

  // The name you'll play under: your username, or a guest name that isn't
  // anyone's username.
  async function playerFor(req) {
    const user = await signedInUser(req);
    if (user) {
      const pub = publicUser(user);
      if (!pub.username) throw new HttpError(409, { error: 'pick_username', reason: 'Pick a username first' });
      return { userId: user.id, name: pub.username, guest: false, identity: await readIdentity(auth, user.id) };
    }
    const name = typeof req.body?.guestName === 'string' ? req.body.guestName.trim().replace(/\s+/g, ' ') : '';
    if (!GUEST_NAME_PATTERN.test(name)) throw bad('Guest names are 1-20 letters, numbers, spaces, - or _');
    if (auth) {
      const ctx = await auth.$context;
      const taken = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'username', value: name.toLowerCase() }] });
      if (taken) throw new HttpError(409, { error: 'name_taken', reason: "That's someone's username - pick another name" });
    }
    return { userId: null, name, guest: true };
  }

  async function loadSeat(req) {
    const { id } = req.params;
    if (!UUID_RE.test(id)) throw new HttpError(404, { error: 'game_not_found' });
    const game = await store.get(id);
    const token = seatTokenOf(req);
    const user = game ? await signedInUser(req) : null;
    const seat = game && seatFor(game, { token: typeof token === 'string' && token.length <= 100 ? token : null, userId: user?.id });
    if (!seat) throw new HttpError(404, { error: 'game_not_found' });
    return { game, seat };
  }

  const view = (game, seat) => ({ ...seatView(game, seat, now()), ...hub.presenceFor(game, seat) });

  // --- Middleware ------------------------------------------------------------

  // Signed-in requests (cookies) only from the Whiffers sites; guest
  // requests from anywhere the games API already allows.
  router.use(cors((req, cb) => {
    const origin = req.get('Origin');
    const creds = isAuthOrigin(origin);
    cb(null, {
      origin: creds || isAllowedOrigin(origin) ? (origin || true) : false,
      credentials: creds,
      allowedHeaders: ['Content-Type', 'X-Seat-Token'],
      methods: ['GET', 'POST'],
    });
  }));
// "Simple" requests (no CORS preflight, so one round trip fewer): the
// browser sends JSON labelled text/plain, with the game's key inside the
// body rather than in a custom header. Both forms are accepted.
  router.use(express.json({ limit: '16kb', type: ['application/json', 'text/plain'] }));
  const limiter = (windowMs, limit) => (rateLimits ? rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false }) : (req, res, next) => next());
  const createLimiter = limiter(60 * 60 * 1000, 30);
  const joinLimiter = limiter(60 * 60 * 1000, 60);
  const moveLimiter = limiter(60 * 1000, 120);

  // --- Invites ----------------------------------------------------------------

  router.post('/invites', createLimiter, async (req, res, next) => {
    try {
      const settings = parseSettings(req.body?.settings);
      const creator = await playerFor(req);
      await assertRoom(creator.userId);
      let created;
      for (let attempt = 0; ; attempt++) {
        created = createInvite({ settings, creator, now: now() });
        try { await store.insert(created.game); break; } catch (err) {
          if (err.code !== '23505' || attempt >= 4) throw err; // retry an (astronomically rare) code clash
        }
      }
      res.status(201).json({ gameId: created.game.id, code: created.game.code, token: created.token, game: view(created.game, 1) });
    } catch (err) { next(err); }
  });

  router.get('/invites/:code', joinLimiter, async (req, res, next) => {
    try {
      const code = String(req.params.code).toUpperCase();
      const game = CODE_RE.test(code) ? await store.getByCode(code) : null;
      if (!game) throw new HttpError(404, { error: 'invite_not_found' });
      res.json({ invite: inviteView(game, now()) });
    } catch (err) { next(err); }
  });

  router.post('/invites/:code/join', joinLimiter, async (req, res, next) => {
    try {
      const code = String(req.params.code).toUpperCase();
      const found = CODE_RE.test(code) ? await store.getByCode(code) : null;
      if (!found) throw new HttpError(404, { error: 'invite_not_found' });
      const token = seatTokenOf(req);
      if (token && seatFor(found, { token }) === 1) throw new HttpError(409, { error: 'own_invite', reason: "You can't join your own invite" });
      const joiner = await playerFor(req);
      await assertRoom(joiner.userId);
      const result = await locked(found.id, async () => {
        const game = await store.get(found.id);
        const joined = await joinInvite(game, joiner, now());
        const saved = await saveAndPush(joined.game, game.version);
        return { saved, token: joined.token };
      });
      res.json({ gameId: result.saved.id, token: result.token, game: view(result.saved, 2) });
    } catch (err) { next(err); }
  });

  // --- Games --------------------------------------------------------------------

  // GET with the X-Seat-Token header (or the sign-in cookie), or POST
  // /games/:id/load with the token in the body (a "simple" request).
  const loadGameRoute = async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      // A clock that ran out without the timer firing (e.g. across a
      // restart) ends the game here too.
      const game = checkTimeout(found, now())
        ? await locked(found.id, async () => {
          const fresh = await store.get(found.id);
          const ended = checkTimeout(fresh, now());
          return ended ? saveAndPush(ended, fresh.version) : fresh;
        })
        : found;
      res.json({ game: view(game, seat) });
    } catch (err) { next(err); }
  };
  router.get('/games/:id', moveLimiter, loadGameRoute);
  router.post('/games/:id/load', moveLimiter, loadGameRoute);

  router.post('/games/:id/cancel', moveLimiter, async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      const saved = await locked(found.id, async () => {
        const game = await store.get(found.id);
        return saveAndPush(cancelInvite(game, seat), game.version);
      });
      res.json({ game: view(saved, seat) });
    } catch (err) { next(err); }
  });

  // play / exchange / pass: one move by your seat. A retry of a move that
  // already landed (same clientMoveId) just gets the current game back.
  function moveRoute(kind, parse) {
    return async (req, res, next) => {
      try {
        const payload = parse(req.body);
        const clientMoveId = moveIdOf(req.body);
        const { game: found, seat } = await loadSeat(req);
        const saved = await locked(found.id, async () => {
          const game = await store.get(found.id);
          if (game.lastMoves?.[seat] === clientMoveId) return game;
          let result;
          try {
            result = await applyMove(game, seat, kind, payload, now(), { claim: req.body?.claim });
          } catch (err) {
            if (err instanceof MoveError) {
              if (err.code === 'invalid_move') {
                throw new HttpError(422, { error: 'invalid_move', reason: err.reason, invalidWords: err.invalidWords ?? [], invalidWordCoords: err.invalidWordCoords ?? [] });
              }
              throw new HttpError(409, { error: err.code, game: view(game, seat) });
            }
            if (err instanceof DrawbacksUnavailableError) {
              console.error(`[mp ${game.id}] drawbacks unavailable -`, err.message);
              throw new HttpError(503, { error: 'drawbacks_unavailable', game: view(game, seat) });
            }
            // Inch: Go couldn't rank the move. Nothing was played; the browser retries.
            if (err instanceof BotUnavailableError) {
              console.error(`[mp ${game.id}] move generator unavailable -`, err.message);
              throw new HttpError(503, { error: 'ranking_unavailable', game: view(game, seat) });
            }
            throw err;
          }
          const next = result.timedOut ? result.game : { ...result.game, lastMoves: { ...game.lastMoves, [seat]: clientMoveId } };
          const pushed = await saveAndPush(next, game.version);
          if (result.timedOut) throw new HttpError(410, { error: 'out_of_time', game: view(pushed, seat) });
          return pushed;
        });
        res.json({ game: view(saved, seat) });
      } catch (err) { next(err); }
    };
  }

  router.post('/games/:id/play', moveLimiter, moveRoute('play', (b) => parseTiles(b?.tiles)));
  router.post('/games/:id/exchange', moveLimiter, moveRoute('exchange', (b) => parseLetters(b?.tiles)));
  router.post('/games/:id/pass', moveLimiter, moveRoute('pass', () => null));
  // BS: accept or challenge the other seat's face-down play.
  router.post('/games/:id/decide', moveLimiter, moveRoute('decide', (b) => b?.decision));

  router.post('/games/:id/resign', moveLimiter, async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      const saved = await locked(found.id, async () => {
        const game = await store.get(found.id);
        return saveAndPush(resign(game, seat, now()), game.version);
      });
      res.json({ game: view(saved, seat) });
    } catch (err) { next(err); }
  });

  // You opened Word Lookup mid-game: the game is cheese (games/cheese.js).
  // Your opponent sees it too, live and at the end.
  router.post('/games/:id/cheese', moveLimiter, async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      const saved = await locked(found.id, async () => {
        const game = await store.get(found.id);
        if (game.status !== 'active') return game;
        const state = markCheese(game.state, seat);
        if (state === game.state) return game;
        return saveAndPush({ ...game, state }, game.version);
      });
      res.json({ game: view(saved, seat) });
    } catch (err) { next(err); }
  });

  // Your opponent left (disconnected for 2 minutes on their turn): win.
  router.post('/games/:id/claim', moveLimiter, async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      const saved = await locked(found.id, async () => {
        const game = await store.get(found.id);
        const timedOut = checkTimeout(game, now());
        if (timedOut) return saveAndPush(timedOut, game.version);
        return saveAndPush(claimAbandoned(game, seat, hub.awaySince(game.id, seat === 1 ? 2 : 1), now()), game.version);
      });
      res.json({ game: view(saved, seat) });
    } catch (err) { next(err); }
  });

  // Asks for a rematch for `seat`; both asking starts it. Shared by the
  // ticket's Rematch button and accepting a rematch popup.
  async function askRematch(found, seat) {
      if (!found.rematch?.gameId) {
        await assertRoom(found.seats[seat]?.userId);
        // They asked first, but may have started other games since.
        if (found.rematch?.[3 - seat] && await isFull(found.seats[3 - seat]?.userId)) throw theyAreFull();
      }
      const result = await locked(found.id, async () => {
        const game = await store.get(found.id);
        const { game: updated, rematch, existingId } = await requestRematch(game, seat, now());
        if (existingId) return { saved: game, rematchId: existingId };
        if (rematch) {
          await store.insert(rematch);
          schedule({ ...rematch, version: 0 });
        }
        const saved = await saveAndPush(updated, game.version);
        return { saved, rematchId: rematch?.id ?? null };
      });
      const other = 3 - seat;
      const otherUserId = result.saved.seats[other]?.userId ?? null;
      const pending = book.forRematch(found.id);
      if (result.rematchId) {
        // Started. Whoever asked first may have left the game screen (it
        // sends you to the Viewer once you close the game-over card), so
        // their game socket won't hear it: tell them on the lobby instead.
        if (pending) {
          book.remove(pending.id);
          hub.sendToUser(pending.toId, { type: 'challenge-cancelled', id: pending.id });
        }
        if (otherUserId && !hub.isOnline(found.id, other)) hub.sendToUser(otherUserId, { type: 'rematch-started', gameId: result.rematchId });
      } else if (otherUserId && !pending && !hub.isOnline(found.id, other)) {
        // Only you have asked, and they're no longer on the game screen:
        // they get the challenge popup (unless they turned challenges off).
        const theirs = await readSocial(auth, otherUserId);
        if (theirs.challengesFrom !== 'nobody' && !theirs.blocked?.includes(result.saved.seats[seat]?.userId)) {
          const c = book.add({
            fromId: result.saved.seats[seat]?.userId ?? null,
            fromName: result.saved.seats[seat]?.guest ? 'Guest' : result.saved.seats[seat]?.name ?? 'Guest',
            fromIdentity: result.saved.seats[seat]?.identity ?? null,
            toId: otherUserId,
            toName: result.saved.seats[other]?.name ?? '',
            settings: result.saved.settings,
            rematchOf: found.id,
            rematchSeat: other,
          });
          hub.sendToUser(otherUserId, { type: 'challenge', challenge: challengeView(c) });
        }
      }
      return result;
  }

  router.post('/games/:id/rematch', moveLimiter, async (req, res, next) => {
    try {
      const { game: found, seat } = await loadSeat(req);
      const result = await askRematch(found, seat);
      res.json({ game: view(result.saved, seat), rematchGameId: result.rematchId });
    } catch (err) { next(err); }
  });

  // --- Direct challenges ------------------------------------------------------

  // A signed-in player with a username, or an error.
  async function me(req) {
    const user = await signedInUser(req);
    if (!user) throw new HttpError(401, { error: 'sign_in_required' });
    const pub = publicUser(user);
    if (!pub.username) throw new HttpError(409, { error: 'pick_username', reason: 'Pick a username first' });
    return { id: user.id, name: pub.username };
  }
  async function userByName(name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(name)) return null;
    const ctx = await auth.$context;
    return ctx.adapter.findOne({ model: 'user', where: [{ field: 'username', value: name.toLowerCase() }] });
  }
  const challengeLimiter = limiter(60 * 60 * 1000, 60);

  router.get('/people', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      res.json({ people: await peopleFor({ auth, archive, hub, book, userId: self.id, isFull }) });
    } catch (err) { next(err); }
  });

  async function socialView(social) {
    const ctx = await auth.$context;
    const blocked = [];
    for (const id of social.blocked) {
      const u = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
      if (u?.username) blocked.push(publicUser(u).username);
    }
    return { showOnline: social.showOnline, allowChallenges: social.allowChallenges, challengesFrom: social.challengesFrom, requestsFrom: social.requestsFrom, allowWatching: social.allowWatching, blocked };
  }

  router.get('/social', moveLimiter, async (req, res, next) => {
    try { res.json(await socialView(await readSocial(auth, (await me(req)).id))); } catch (err) { next(err); }
  });
  router.post('/social', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const updated = { ...(await readSocial(auth, self.id)) };
      if (typeof req.body?.showOnline === 'boolean') updated.showOnline = req.body.showOnline;
      if (typeof req.body?.allowWatching === 'boolean') updated.allowWatching = req.body.allowWatching;
      if (typeof req.body?.allowChallenges === 'boolean') {
        updated.challengesFrom = req.body.allowChallenges ? (updated.challengesFrom === 'nobody' ? 'all' : updated.challengesFrom) : 'nobody';
      }
      if (CHALLENGES_FROM.includes(req.body?.challengesFrom)) updated.challengesFrom = req.body.challengesFrom;
      if (REQUESTS_FROM.includes(req.body?.requestsFrom)) updated.requestsFrom = req.body.requestsFrom;
      updated.allowChallenges = updated.challengesFrom !== 'nobody';
      const before = await readSocial(auth, self.id);
      const saved = await writeSocial(auth, self.id, updated);
      // Hiding or showing yourself while online changes what your people see.
      if (before.showOnline !== saved.showOnline && hub.userStatus(self.id) === 'online') tellPeopleOf(self.id, { force: true });
      res.json(await socialView(saved));
    } catch (err) { next(err); }
  });
  router.post('/social/block', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.body?.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found' });
      const current = await readSocial(auth, self.id);
      const blocked = new Set(current.blocked);
      if (req.body?.blocked === false) blocked.delete(target.id);
      else {
        blocked.add(target.id);
        // Blocking ends a friendship or request too (silently).
        await removeFriendship(auth, self.id, target.id);
      }
      res.json(await socialView(await writeSocial(auth, self.id, { ...current, blocked: [...blocked] })));
    } catch (err) { next(err); }
  });

  router.get('/challenges', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const out = book.outgoing(self.id);
      res.json({ incoming: book.incoming(self.id).map(challengeView), outgoing: out ? challengeView(out) : null });
    } catch (err) { next(err); }
  });

  // Every "can't challenge" reason looks the same to the challenger, so
  // nobody learns they've been blocked or that someone's hiding.
  const unavailable = () => new HttpError(409, { error: 'unavailable', reason: 'They are not available right now' });

  router.post('/challenges', challengeLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.body?.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found' });
      const settings = { ...parseSettings(req.body?.settings), firstPlayer: 'random' };
      await assertRoom(self.id);
      if (book.outgoing(self.id)) throw new HttpError(409, { error: 'already_challenging', reason: 'You already have a challenge waiting' });
      if (book.cooling(self.id, target.id)) throw new HttpError(429, { error: 'too_soon', reason: 'Give them a minute before asking again' });
      const played = (await opponentsOf(archive, self.id)).some((p) => p.userId === target.id);
      const friend = relation(await friendshipOf(auth, self.id, target.id), self.id) === 'friends';
      if (!played && !friend) throw new HttpError(403, { error: 'not_played', reason: 'You can challenge friends and people you have played' });
      const theirs = await readSocial(auth, target.id);
      if (!mayChallenge(theirs, { friend, played }) || theirs.blocked.includes(self.id) || (await visibleStatus(auth, hub, target.id)) !== 'online' || await isFull(target.id)) throw unavailable();
      const c = book.add({ fromId: self.id, fromName: self.name, fromIdentity: await readIdentity(auth, self.id), toId: target.id, toName: publicUser(target).username, settings });
      hub.sendToUser(target.id, { type: 'challenge', challenge: challengeView(c) });
      res.status(201).json({ challenge: challengeView(c) });
    } catch (err) { next(err); }
  });

  // The challenged player says yes: an invite from the challenger, joined by
  // them, exactly like a friend game started from a link.
  router.post('/challenges/:id/accept', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const c = book.get(String(req.params.id));
      if (!c || c.toId !== self.id) throw new HttpError(404, { error: 'challenge_not_found' });
      if (c.rematchOf) {
        const found = await store.get(c.rematchOf);
        if (!found || found.seats[c.rematchSeat]?.userId !== self.id) {
          book.remove(c.id);
          throw new HttpError(404, { error: 'challenge_not_found' });
        }
        const result = await askRematch(found, c.rematchSeat);
        book.remove(c.id);
        res.json({ gameId: result.rematchId });
        return;
      }
      await assertRoom(self.id); // the challenge stays, to accept after finishing one
      if (await isFull(c.fromId)) {
        book.remove(c.id);
        hub.sendToUser(c.fromId, { type: 'challenge-ended', id: c.id, reason: 'unavailable' });
        hub.sendToUser(c.toId, { type: 'challenge-cancelled', id: c.id });
        throw theyAreFull();
      }
      book.remove(c.id);
      const created = createInvite({ settings: c.settings, creator: { userId: c.fromId, name: c.fromName, guest: false, identity: await readIdentity(auth, c.fromId) }, now: now() });
      await store.insert(created.game);
      const saved = await locked(created.game.id, async () => {
        const game = await store.get(created.game.id);
        const joined = await joinInvite(game, { userId: self.id, name: self.name, guest: false, identity: await readIdentity(auth, self.id) }, now());
        return saveAndPush(joined.game, game.version);
      });
      hub.sendToUser(c.fromId, { type: 'challenge-accepted', id: c.id, gameId: saved.id });
      res.json({ gameId: saved.id });
    } catch (err) { next(err); }
  });

  router.post('/challenges/:id/decline', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const c = book.get(String(req.params.id));
      if (!c || c.toId !== self.id) throw new HttpError(404, { error: 'challenge_not_found' });
      book.remove(c.id, { cool: true });
      hub.sendToUser(c.fromId, { type: 'challenge-ended', id: c.id, reason: 'unavailable' });
      hub.sendToUser(c.toId, { type: 'challenge-cancelled', id: c.id }); // their other tabs
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  router.post('/challenges/:id/cancel', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const c = book.get(String(req.params.id));
      if (!c || c.fromId !== self.id) throw new HttpError(404, { error: 'challenge_not_found' });
      book.remove(c.id);
      hub.sendToUser(c.toId, { type: 'challenge-cancelled', id: c.id });
      hub.sendToUser(c.fromId, { type: 'challenge-ended', id: c.id, reason: 'cancelled' });
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // --- Friends -----------------------------------------------------------------

  const friendLimiter = limiter(60 * 60 * 1000, 60);
  const nameOf = async (id) => {
    const ctx = await auth.$context;
    const u = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
    return u?.username ? publicUser(u).username : null;
  };
  // Whether a request from `fromId` reaches `toId` at all. One that doesn't
  // (blocked, or their settings say no) is still saved, so it looks "sent"
  // to the asker like any other - they're never told.
  async function requestReaches(fromId, toId) {
    const theirs = await readSocial(auth, toId);
    if (theirs.blocked.includes(fromId) || theirs.requestsFrom === 'nobody') return false;
    if (theirs.requestsFrom === 'played') return (await opponentsOf(archive, toId)).some((p) => p.userId === fromId);
    return true;
  }

  router.get('/friends', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const played = new Set((await opponentsOf(archive, self.id)).map((p) => p.userId));
      const out = { friends: [], incoming: [], outgoing: [] };
      for (const f of await friendshipsFor(auth, self.id)) {
        const name = await nameOf(f.otherId);
        if (!name) continue;
        const entry = { username: name.toLowerCase(), name, at: f.at, played: played.has(f.otherId), avatar: (await readIdentity(auth, f.otherId))?.avatar ?? null };
        if (f.relation === 'friends') out.friends.push(entry);
        else if (f.relation === 'sent') out.outgoing.push(entry);
        else if (f.relation === 'received' && await requestReaches(f.otherId, self.id)) out.incoming.push(entry);
      }
      for (const list of Object.values(out)) list.sort((a, b) => b.at - a.at);
      res.json(out);
    } catch (err) { next(err); }
  });

  router.get('/friends/:username', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.params.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found' });
      let rel = relation(await friendshipOf(auth, self.id, target.id), self.id);
      // A request they can't see doesn't show as one to answer either.
      if (rel === 'received' && !(await requestReaches(target.id, self.id))) rel = 'none';
      res.json({ relation: rel });
    } catch (err) { next(err); }
  });

  router.post('/friends/request', friendLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.body?.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found', reason: 'No player with that username' });
      const before = relation(await friendshipOf(auth, self.id, target.id), self.id);
      let rel;
      try { rel = await requestFriend(auth, self.id, target.id); } catch (err) {
        if (err.code === 'too_many_requests') throw new HttpError(429, { error: 'too_many_requests', reason: 'You have a lot of requests waiting. Cancel some first.' });
        throw err;
      }
      if (rel === 'friends' && before === 'received') hub.sendToUser(target.id, { type: 'friends-changed' });
      else if (rel === 'sent' && before === 'none' && await requestReaches(self.id, target.id)) hub.sendToUser(target.id, { type: 'friends-changed' });
      res.json({ relation: rel });
    } catch (err) { next(err); }
  });

  router.post('/friends/accept', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.body?.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found' });
      const rel = (await requestReaches(target.id, self.id)) ? await acceptFriend(auth, self.id, target.id) : 'none';
      if (rel === 'friends') hub.sendToUser(target.id, { type: 'friends-changed' });
      hub.sendToUser(self.id, { type: 'friends-changed' }); // your other tabs
      res.json({ relation: rel });
    } catch (err) { next(err); }
  });

  // Not announced to the other player.
  router.post('/friends/remove', moveLimiter, async (req, res, next) => {
    try {
      const self = await me(req);
      const target = await userByName(req.body?.username);
      if (!target || target.id === self.id) throw new HttpError(404, { error: 'player_not_found' });
      // Their request to you is declined (they still see it as sent);
      // anything else - your own request, a friendship - is removed.
      const rel = relation(await friendshipOf(auth, self.id, target.id), self.id);
      if (rel === 'received') await declineFriend(auth, self.id, target.id);
      else if (rel !== 'none') await removeFriendship(auth, self.id, target.id);
      hub.sendToUser(self.id, { type: 'friends-changed' }); // your other tabs
      res.json({ relation: 'none' });
    } catch (err) { next(err); }
  });

  // Errors: known ones carry their own status/body; anything else is logged
  // with a request id - no internals leak.
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    if (err instanceof GameRuleError) return res.status(err.status).json({ error: err.code, reason: err.reason });
    if (err.type === 'entity.too.large' || err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_request' });
    const requestId = crypto.randomUUID();
    console.error(`[mp ${requestId}]`, err);
    res.status(500).json({ error: 'internal_error', requestId });
  });

  function close() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    book.close();
    hub.close();
  }

  return { router, attachSockets: hub.attach, resumeTimers, close, hub };
}
