// Watching live games: a public list of the games going on now, and one
// game as a watcher sees it. Anyone can watch, signed in or not.
//
//   GET /watch             { games: [...] }, newest move first
//   GET /watch/:id?v=&w=   { game, watchers } - or { unchanged: true, watchers }
//                          if version v is still the latest. w: a random id
//                          for this tab, so watchers can be counted.
//
// What a watcher sees is the one thing to be careful with: the players can
// open this page too, in a second tab.
//   - Against a bot: what the player sees (their rack included), plus the
//     bot's drawback. Never the bot's rack.
//   - Two people: what both of them already know, plus both drawbacks. No
//     racks, no exchanged letters, and no hidden score cut or gift, until
//     the game is over.
// The players only learn the other side's drawback at the end, and could
// look here in a second tab. Sid chose to show them anyway (2027-01-01).
// The Daily is never here (everyone gets the same tiles), and neither is
// Daily Starter (mini/, its own table).
//
// A player can turn watching off ("Let people watch my games", auth/
// userData.js); hiding yourself (showOnline off) does too. In a game
// between two people, both have to allow it.

import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { getRequestUser } from '../auth/mount.js';
import { isAuthOrigin } from '../auth/auth.js';
import { readSocial, readIdentity } from '../auth/userData.js';
import { publicIdentity } from '../auth/looks.js';
import { alphabetizeRack } from '../rules/rack.js';
import { timeLeft } from '../mp/clock.js';
import { botTimeLeft, isOutOfTime } from './botClock.js';
import { findLiveGames, loadLiveGame } from './repo.js';
import { isAllowedOrigin, UUID_RE } from './routes.js';
import { hiddenPointsOf, toClientSnapshot } from './view.js';

// Listed while someone has moved in the last few minutes (a bot game left
// open in a closed tab runs its clock down for much longer than that).
export const LIVE_MS = 10 * 60 * 1000;
const MAX_LISTED = 60;
const LIST_CACHE_MS = 4000;
const GAME_CACHE_MS = 1000;
const PERSON_CACHE_MS = 15_000;
const WATCHER_GONE_MS = 10_000;
const MAX_WATCHERS = 1000; // per game

const WATCHER_RE = /^[A-Za-z0-9_-]{8,40}$/;

// --- One shape for both kinds of game ---------------------------------------

// players[seat]: { userId, name, guest, botId }
const fromBotRow = (row) => ({
  id: row.id,
  kind: 'bot',
  mode: row.mode,
  lexicon: row.state.lexicon,
  version: row.version,
  updatedAt: new Date(row.updated_at).getTime(),
  state: row.state,
  clock: row.state.clock ?? null,
  players: {
    1: { userId: row.user_id ?? null, name: row.user_name ?? 'Guest', guest: !row.user_id, botId: null },
    2: { userId: null, name: null, guest: false, botId: row.opponent_id },
  },
});

const fromMpGame = (g) => ({
  id: g.id,
  kind: 'mp',
  mode: g.settings.mode,
  lexicon: g.settings.lexicon,
  version: g.version,
  updatedAt: g.updatedAt ?? g.createdAt,
  state: g.state,
  clock: g.clock,
  players: Object.fromEntries([1, 2].map((s) => {
    const seat = g.seats[s];
    // Like the archive: a guest's typed name isn't shown to everyone.
    return [s, { userId: seat.userId ?? null, name: seat.guest ? 'Guest' : seat.name, guest: !!seat.guest, botId: null }];
  })),
});

const signedInIds = (game) => [1, 2].map((s) => game.players[s].userId).filter(Boolean);

// --- What a watcher sees ----------------------------------------------------

// Between two people: each score as their opponent sees it, minus any gift
// they haven't been told about themselves.
function publicHistory(state) {
  const hidden = { 1: 0, 2: 0 };
  const gift = { 1: 0, 2: 0 };
  return state.history.map((h) => {
    const p = h.player;
    if (h.hiddenAfter != null) hidden[p] = h.hiddenAfter;
    if (h.giftAfter != null) gift[p] = h.giftAfter;
    const cut = h.hiddenAfter != null && h.fullScore != null && h.fullScore > h.score;
    return entryOf(h, state.ended
      ? { score: h.score, total: h.total }
      : { score: (cut ? h.fullScore : h.score) - (h.giftBonus ?? 0), total: h.total + hidden[p] - gift[p] });
  });
}

// Copies only what's listed here, so a new field on a history entry stays
// private until someone adds it.
const entryOf = (h, { score, total }) => ({
  player: h.player,
  type: h.type,
  placed: h.placed,
  words: h.words,
  score,
  total,
  isBingo: !!h.isBingo,
  ...(h.type === 'exchange' ? { exchangedCount: h.exchangedCount ?? h.exchanged?.length ?? 0 } : {}),
  ...(h.stepIn ? { stepIn: true } : {}),
  // BS: flipped face up for both when it was decided (view.js).
  ...(h.bs ? { bs: h.bs } : {}),
});

export function watchView(game, now) {
  const { state, kind } = game;
  const ended = !!state.ended;
  const base = {
    gameId: game.id,
    kind,
    mode: game.mode,
    lexicon: game.lexicon,
    version: game.version,
    board: state.board,
    blankTiles: state.blankTiles,
    currentPlayer: state.currentPlayer,
    ended,
    endReason: ended ? state.endReason : null,
    winner: ended ? ({ player: 1, bot: 2 }[state.final?.winner] ?? null) : null,
    clock: game.clock ? clockOf(game, now) : null,
    // A BS play waiting to be believed or challenged: who and how much,
    // never the letters or whether it's a bluff.
    claim: state.bs?.pending ? { player: state.bs.pending.player, points: state.bs.pending.claim } : null,
  };
  const finals = { 1: state.final?.player1Score, 2: state.final?.player2Score };

  if (kind === 'bot') {
    // The player's own snapshot decides what's hidden.
    const snap = toClientSnapshot(game.id, game.version, state, { now });
    return {
      ...base,
      scores: ended ? finals : { 1: snap.scores.player1, 2: snap.scores.player2 },
      history: snap.history.map((h) => ({ ...entryOf(h, h), ...(h.player === 1 && h.rack !== undefined ? { rack: h.rack } : {}) })),
      unseen: snap.unseen,
      racks: { 1: snap.myRack, 2: null },
      drawbacks: state.drawbacks ? { 1: state.drawbacks.ids[1], 2: state.drawbacks.ids[2] } : null,
    };
  }
  const scoreOf = (p) => state.scores[p] + hiddenPointsOf(state, p) - (state.drawbacks?.giftPoints?.[p] ?? 0);
  return {
    ...base,
    scores: ended ? finals : { 1: scoreOf(1), 2: scoreOf(2) },
    history: publicHistory(state),
    unseen: alphabetizeRack([...state.bag, ...state.racks[1], ...state.racks[2]]),
    racks: { 1: null, 2: null },
    drawbacks: state.drawbacks ? { 1: state.drawbacks.ids[1], 2: state.drawbacks.ids[2] } : null,
  };
}

// The board as one short string for the list: rows joined by '/', '.' for an
// empty square, lowercase for a blank. `last` is the newest play's squares,
// as [row, col].
export function boardLine(view) {
  const blanks = new Set((view.blankTiles ?? []).map((b) => `${b.row},${b.col}`));
  const board = view.board.map((row, r) => row.map((cell, c) => (
    typeof cell !== 'string' || !cell ? '.' : blanks.has(`${r},${c}`) ? cell.toLowerCase() : cell.toUpperCase()
  )).join('')).join('/');
  const last = view.history.findLast((h) => h.placed?.length)?.placed ?? [];
  return { board, last: last.map((t) => [t.row, t.col]) };
}

function clockOf(game, now) {
  const { clock, state, kind } = game;
  const running = !state.ended && clock.turnStartedAt != null ? state.currentPlayer : null;
  const left = (p) => (running === p ? timeLeft(clock, p, p, now) : clock.remaining[p]);
  return { 1: left(1), 2: kind === 'mp' ? left(2) : botTimeLeft(state, now), initialMs: clock.initialMs, running };
}

// --- Routes -----------------------------------------------------------------

/**
 * @param {object} opts.pool      the games database (bot games)
 * @param {object} opts.mpStore   mp/store.js (games between people)
 * @param {object|null} opts.auth Better Auth, or null
 * @param {(userId, msg) => void} [opts.notify]  tells a player's open tabs
 *   how many are watching: { type: 'watchers', gameId, count }
 */
export function createWatch({ pool, mpStore, auth, notify = () => {}, now = Date.now, rateLimits = true }) {
  const router = express.Router();
  router.use(cors((req, cb) => {
    const origin = req.get('Origin');
    const creds = isAuthOrigin(origin);
    cb(null, { origin: creds || isAllowedOrigin(origin) ? (origin || true) : false, credentials: creds, methods: ['GET'] });
  }));
  // A tab asks every couple of seconds.
  if (rateLimits) router.use(rateLimit({ windowMs: 60 * 1000, limit: 240, standardHeaders: 'draft-7', legacyHeaders: false }));

  // Short-lived caches, so many watchers cost the database no more than one.
  function cached(ms, load, max = 500) {
    const entries = new Map();
    return (key) => {
      const hit = entries.get(key);
      if (hit && now() - hit.at < ms) return hit.value;
      if (entries.size >= max) entries.clear();
      const value = load(key);
      entries.set(key, { at: now(), value });
      value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
      return value;
    };
  }

  const personOf = cached(PERSON_CACHE_MS, async (userId) => {
    const [social, identity] = await Promise.all([readSocial(auth, userId), readIdentity(auth, userId)]);
    return { social, identity };
  });

  const liveGames = cached(LIST_CACHE_MS, async () => {
    const since = now() - LIVE_MS;
    const [bots, people] = await Promise.all([findLiveGames(pool, since, MAX_LISTED), mpStore.listActive()]);
    return [
      ...bots.map(fromBotRow).filter((g) => !isOutOfTime(g.state, now())),
      ...people.filter((g) => g.state && !g.state.ended).map(fromMpGame).filter((g) => g.updatedAt >= since),
    ].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_LISTED);
  });

  const gameById = cached(GAME_CACHE_MS, async (id) => {
    const row = await loadLiveGame(pool, id);
    if (row) return row.mode === 'daily' ? null : fromBotRow(row);
    const g = await mpStore.get(id);
    return g?.state ? fromMpGame(g) : null;
  });

  // Every signed-in player in it allows watching, and hasn't blocked you.
  // A game with nobody signed in has nobody to ask, so it's never shown.
  async function mayWatch(game, viewerId) {
    const ids = signedInIds(game);
    if (!auth || !ids.length) return false;
    for (const id of ids) {
      const { social } = await personOf(id);
      if (!social.allowWatching || !social.showOnline) return false;
      if (viewerId && viewerId !== id && social.blocked.includes(viewerId)) return false;
    }
    return true;
  }

  async function playersOf(game) {
    const out = {};
    for (const s of [1, 2]) {
      const p = game.players[s];
      const identity = p.userId ? (await personOf(p.userId)).identity : null;
      out[s] = { name: p.name, guest: p.guest, botId: p.botId, ...publicIdentity(identity) };
    }
    return out;
  }

  async function viewerOf(req) {
    if (!auth) return null;
    const origin = req.get('Origin');
    if (origin && !isAuthOrigin(origin)) return null;
    try { return (await getRequestUser(auth, req))?.id ?? null; } catch { return null; }
  }

  // --- Who's watching ---
  const watching = new Map(); // gameId -> { seen: Map(tab id -> when), players: [userId], told }
  const countOf = (id) => watching.get(id)?.seen.size ?? 0;
  function tell(id) {
    const w = watching.get(id);
    if (!w || w.told === w.seen.size) return;
    w.told = w.seen.size;
    for (const userId of w.players) notify(userId, { type: 'watchers', gameId: id, count: w.told });
  }
  function noteWatcher(game, viewerId, tab) {
    const players = signedInIds(game);
    if (typeof tab !== 'string' || !WATCHER_RE.test(tab) || players.includes(viewerId)) return;
    if (!watching.has(game.id)) watching.set(game.id, { seen: new Map(), players, told: 0 });
    const { seen } = watching.get(game.id);
    if (seen.has(tab) || seen.size < MAX_WATCHERS) seen.set(tab, now());
    tell(game.id);
  }
  function dropGone() {
    for (const [id, w] of watching) {
      for (const [tab, at] of w.seen) if (now() - at > WATCHER_GONE_MS) w.seen.delete(tab);
      // Said again each time, so a player who reloaded gets the count back.
      if (w.seen.size) w.told = null;
      tell(id);
      if (!w.seen.size) watching.delete(id);
    }
  }
  const sweep = setInterval(dropGone, 5000);
  sweep.unref();

  router.get('/', async (req, res, next) => {
    try {
      const viewerId = await viewerOf(req);
      const games = [];
      for (const game of await liveGames('all')) {
        if (!(await mayWatch(game, viewerId))) continue;
        const view = watchView(game, now());
        games.push({
          gameId: game.id,
          kind: game.kind,
          mode: game.mode,
          lexicon: game.lexicon,
          players: await playersOf(game),
          scores: view.scores,
          currentPlayer: view.currentPlayer,
          clock: view.clock,
          ...boardLine(view),
          tilesLeft: game.state.bag.length,
          watchers: countOf(game.id),
          yours: !!viewerId && signedInIds(game).includes(viewerId),
        });
      }
      res.json({ games });
    } catch (err) { next(err); }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = req.params;
      const viewerId = await viewerOf(req);
      const game = UUID_RE.test(id) ? await gameById(id) : null;
      if (!game || !(await mayWatch(game, viewerId))) return res.status(404).json({ error: 'game_not_found' });
      if (!game.state.ended) noteWatcher(game, viewerId, req.query.w);
      const watchers = countOf(id);
      if (req.query.v !== undefined && Number(req.query.v) === game.version) return res.json({ unchanged: true, watchers });
      res.json({ game: { ...watchView(game, now()), players: await playersOf(game) }, watchers });
    } catch (err) { next(err); }
  });

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    console.error('[watch]', err);
    res.status(500).json({ error: 'internal_error' });
  });

  return { router, dropGone, close: () => clearInterval(sweep) };
}
