// Wires accounts into an Express app: Better Auth's own routes under
// /api/auth, plus /me, with CORS that allows signed-in (credentialed)
// requests from the Whiffers sites only. Used by index.js and the local dev
// server (scripts/dev-games-server.mjs).

import cors from 'cors';
import express from 'express';
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node';
import { getMigrations } from 'better-auth/db/migration';
import { isAuthOrigin, CLIENT_IP_HEADER, USERNAME_PATTERN } from './auth.js';
import { readUserData, writeUserData, MAX_DATA_BYTES } from './userData.js';
import { identityFrom } from './looks.js';
import { cleanResult, recordPuzzleResult, readPuzzleStats, createPuzzleLimiter } from './puzzles.js';
import { summaryFor, detailFor, summaryForSeat, botSeatOf, ONLY } from '../games/archive.js';
import { OPPONENTS } from '../rules/opponents.js';
import { WINNY } from '../film/run.js';
import { getTodayDateKey } from '../games/daily.js';
import { dailyStreak, finishedDaily } from '../games/dailyStreak.js';
import { profileStats } from '../games/profile.js';
import { friendshipsFor } from './friends.js';
import { unlocksFromLines } from './unlocks.js';
import { pointsFor, pointsToNext, levelAt } from './levels.js';
import { planOf, hasPlus } from './plan.js';

// Paths that need credentialed CORS instead of the app's open CORS.
export const isAuthPath = (path) => path.startsWith('/api/auth') || path === '/me' || path.startsWith('/me/');

export function authCors(env = process.env) {
  return cors({ origin: (origin, cb) => cb(null, !origin || isAuthOrigin(origin, env)), credentials: true });
}

// Creates or updates Better Auth's tables (user, session, account,
// verification). Idempotent, so it runs on every boot like ensureSchema.
export async function ensureAuthSchema(auth) {
  const { runMigrations, toBeCreated, toBeAdded } = await getMigrations(auth.options);
  if (toBeCreated.length || toBeAdded.length) {
    console.log(`[auth] migrating: ${toBeCreated.map((t) => t.table).join(', ') || 'no new tables'}${toBeAdded.length ? ` (+ columns on ${toBeAdded.map((t) => t.table).join(', ')})` : ''}`);
  }
  await runMigrations();
}

// How many games a player's unlocks, level and stats look back over.
const MAX_LINES = 10_000;

// The signed-in user for a request, or null.
export async function getRequestUser(auth, req) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  return session?.user ?? null;
}

// Middleware: req.user is the signed-in user or null...
export const optionalUser = (auth) => async (req, _res, next) => {
  try { req.user = await getRequestUser(auth, req); } catch { req.user = null; }
  next();
};

// ...or a 401 when nobody's signed in.
export const requireUser = (auth) => async (req, res, next) => {
  try { req.user = await getRequestUser(auth, req); } catch { req.user = null; }
  if (!req.user) return res.status(401).json({ error: 'Sign in required' });
  next();
};

// What the frontend gets to know about you.
export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    // The as-typed casing (displayUsername) only when it's the same name as
    // the unique, lowercased username - so nobody can show up as "Wally"
    // while owning a different username.
    username: user.username
      ? (user.displayUsername?.toLowerCase() === user.username ? user.displayUsername : user.username)
      : null,
    role: user.role || 'player',
    plan: planOf(user),
    needsUsername: !user.username,
  };
}

// Saved games remember a signed-in opponent by account id. Before anything
// goes out, every opponent ({ kind, userId }) anywhere in `value` gets their
// username as it is today - `name` to show, `username` for the link to their
// profile - and loses the id. Someone whose account is gone keeps the name
// saved with the game, with no link. Changes `value` in place.
export async function withCurrentNames(auth, value) {
  const nodes = [];
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if ('userId' in v && 'kind' in v) nodes.push(v);
    Object.values(v).forEach(walk);
  };
  walk(value);
  const ids = [...new Set(nodes.map((n) => n.userId).filter(Boolean))];
  const found = new Map();
  if (ids.length) {
    const ctx = await auth.$context;
    await Promise.all(ids.map(async (id) => {
      const user = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
      if (user?.username) found.set(id, publicUser(user).username);
    }));
  }
  for (const n of nodes) {
    const current = n.userId ? found.get(n.userId) : null;
    if (current) n.name = current;
    if (n.kind === 'player') n.username = current ? current.toLowerCase() : null;
    delete n.userId;
  }
  return value;
}

// opts.archive: saved games (games/archive.js) for /me/games. opts.minis:
// (userId) => their Daily Starter games that count (mini/repo.js countedMinis).
export function mountAuth(app, auth, env = process.env, { archive = null, minis = async () => [] } = {}) {
  const corsMiddleware = authCors(env);
  // Better Auth reads the request body itself, so its routes go in before
  // any express.json(). Its rate limits need the visitor's IP: hand it
  // Express's req.ip (which honours 'trust proxy') in our own header,
  // overwriting anything a client sent, rather than trusting a raw
  // X-Forwarded-For that anyone can fake.
  const withClientIp = (req, _res, next) => { req.headers[CLIENT_IP_HEADER] = req.ip || ''; next(); };
  app.all('/api/auth/*splat', corsMiddleware, withClientIp, toNodeHandler(auth));

  // Unlocks the server can prove (auth/unlocks.js), folded into the player's
  // saved unlocks so each keeps the time it was first earned, and the level
  // those and their games come to (auth/levels.js). Returns the
  // saved progress as it now stands, and the points to the next level (toNext).
  // A caller that needs the player's game
  // lines or puzzle stats itself (the profile) passes them in - as values or
  // pending promises - so each is read once; every read here runs at once.
  async function refreshUnlocks(userId, { lines: givenLines, puzzles: givenPuzzles, minis: givenMinis } = {}) {
    const [stored, lines, puzzles, friends, starters] = await Promise.all([
      readUserData(auth, userId),
      givenLines ?? (archive ? archive.linesForUser(userId, { limit: MAX_LINES }) : []),
      givenPuzzles ?? readPuzzleStats(auth, userId),
      friendshipsFor(auth, userId).catch(() => []),
      givenMinis ?? minis(userId),
    ]);
    const since = friends.filter((f) => f.relation === 'friends').map((f) => f.at).filter(Number.isFinite).sort((a, b) => a - b)[0];
    const earned = unlocksFromLines(lines, { hwr: stored.data.hwr, puzzles, friendsSince: since ? new Date(since).toISOString() : null });
    const fresh = Object.entries(earned).filter(([id]) => !stored.data.unlocks?.[id]);
    const add = Object.fromEntries(fresh.map(([id, at]) => [id, { at, seen: false }]));
    const points = pointsFor({ lines, unlocks: { ...stored.data.unlocks, ...add }, starters });
    const level = Math.max(stored.data.level ?? 0, levelAt(points));
    const toNext = pointsToNext(points, level);
    if (!fresh.length && level === stored.data.level) return { ...stored, toNext };
    try {
      return { ...await writeUserData(auth, userId, { unlocks: add }, { level }), toNext };
    } catch (err) {
      // Showing them matters more than storing them: store next time.
      console.error('saving unlocks failed:', err.message);
      return { ...stored, toNext, data: { ...stored.data, level, unlocks: { ...stored.data.unlocks, ...add } } };
    }
  }

  // Game lists: ?offRecord=1 for the "Off the record" tab, otherwise the
  // games that count (off-the-record ones left out).
  const offRecordParam = (req) => req.query.offRecord === '1';
  // ?only=people etc.: one profile tab's games (games/archive.js ONLY).
  const onlyParam = (req) => (ONLY.includes(req.query.only) ? req.query.only : null);

  const me = express.Router();
  me.use(corsMiddleware);
  me.get('/', optionalUser(auth), (req, res) => res.json({ user: publicUser(req.user) }));

  // Saved progress (userData.js). PUT merges with what's stored, so two
  // devices can't wipe each other's progress; both return the result.
  me.get('/data', requireUser(auth), async (req, res) => {
    try { res.json(await refreshUnlocks(req.user.id)); } catch (err) {
      console.error('GET /me/data failed:', err.message);
      res.status(500).json({ error: 'Could not load saved progress' });
    }
  });
  me.put('/data', requireUser(auth), express.json({ limit: MAX_DATA_BYTES }), async (req, res) => {
    try { res.json(await writeUserData(auth, req.user.id, req.body?.data)); } catch (err) {
      console.error('PUT /me/data failed:', err.message);
      res.status(500).json({ error: 'Could not save progress' });
    }
  });
  // A finished puzzle (auth/puzzles.js). Sent as plain text so the browser
  // needs no CORS preflight; JSON is accepted too.
  const puzzleLimit = createPuzzleLimiter();
  me.post('/puzzles', requireUser(auth), express.text({ type: () => true, limit: '2kb' }), async (req, res) => {
    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; } catch { body = null; }
    const result = cleanResult(body);
    if (!result) return res.status(400).json({ error: 'bad_result' });
    if (!puzzleLimit(req.user.id)) return res.status(429).json({ error: 'too_many' });
    try { res.json({ puzzles: await recordPuzzleResult(auth, req.user.id, result) }); } catch (err) {
      console.error('POST /me/puzzles failed:', err.message);
      res.status(500).json({ error: 'Could not save that puzzle' });
    }
  });
  // Your dailies: { streak, play, starter }, the days in a row and the days
  // you've finished of each kind.
  me.get('/daily', requireUser(auth), async (req, res) => {
    try {
      const [lines, starters] = await Promise.all([
        archive ? archive.linesForUser(req.user.id, { mode: 'daily' }) : [],
        minis(req.user.id),
      ]);
      const play = lines.filter(finishedDaily).map((l) => ({ day: l.dailyDate, endedAt: l.endedAt }));
      const starter = starters.filter((g) => g.endReason !== 'resigned');
      res.json({
        streak: dailyStreak([...play, ...starter], getTodayDateKey()),
        play: [...new Set(play.map((g) => g.day))],
        starter: starter.map((g) => g.day),
      });
    } catch (err) {
      console.error('GET /me/daily failed:', err.message);
      res.status(500).json({ error: 'Could not load your dailies' });
    }
  });
  // Your finished games (saved whenever you were signed in), newest first,
  // from your side. ?before=<endedAt> pages back; ?limit= up to 50.
  me.get('/games', requireUser(auth), async (req, res) => {
    if (!archive) return res.json({ games: [], next: null });
    try {
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const before = req.query.before != null && /^\d+$/.test(String(req.query.before)) ? Number(req.query.before) : null;
      const records = await archive.listForUser(req.user.id, { limit, before, offRecord: offRecordParam(req) });
      const games = records.map((r) => summaryFor(r, req.user.id));
      res.json({ games: await withCurrentNames(auth, games), next: games.length === limit ? games[games.length - 1].endedAt : null });
    } catch (err) {
      console.error('GET /me/games failed:', err.message);
      res.status(500).json({ error: 'Could not load your games' });
    }
  });
  // One game in full, for replay.
  me.get('/games/:id', requireUser(auth), async (req, res) => {
    if (!archive || !/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(404).json({ error: 'game_not_found' });
    try {
      const record = await archive.getForUser(req.user.id, req.params.id);
      if (!record) return res.status(404).json({ error: 'game_not_found' });
      res.json({ game: await withCurrentNames(auth, detailFor(record, req.user.id)) });
    } catch (err) {
      console.error('GET /me/games/:id failed:', err.message);
      res.status(500).json({ error: 'Could not load that game' });
    }
  });
  app.use('/me', me);

  // Public profiles: anyone (signed in or not) can see a player's stats and
  // finished games at /profiles/<username>. Only the username and join date
  // are shown about the person - never their email or Google name. Open
  // CORS: nothing here depends on who's asking.
  const profiles = express.Router();
  profiles.use(cors());
  profiles.param('username', async (req, res, next, name) => {
    if (!USERNAME_PATTERN.test(name)) return res.status(404).json({ error: 'player_not_found' });
    try {
      const ctx = await auth.$context;
      const user = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'username', value: name.toLowerCase() }] });
      if (!user) return res.status(404).json({ error: 'player_not_found' });
      req.profileUser = user;
      next();
    } catch (err) {
      console.error('profile lookup failed:', err.message);
      res.status(500).json({ error: 'Could not load that profile' });
    }
  });
  profiles.get('/:username', async (req, res) => {
    try {
      const user = req.profileUser;
      // Their games and puzzle stats are read once, alongside their saved
      // progress and friendships (refreshUnlocks), not one after another.
      const linesP = archive ? archive.linesForUser(user.id, { limit: MAX_LINES }) : Promise.resolve([]);
      const puzzlesP = readPuzzleStats(auth, user.id);
      const minisP = minis(user.id);
      // Don't let a failure surface as an unhandled rejection before
      // refreshUnlocks awaits them; the awaits below still throw.
      linesP.catch(() => {}); puzzlesP.catch(() => {}); minisP.catch(() => {});
      const { data: saved, toNext } = await refreshUnlocks(user.id, { lines: linesP, puzzles: puzzlesP, minis: minisP });
      const [lines, puzzles, starters] = await Promise.all([linesP, puzzlesP, minisP]);
      // Daily Starter: apart from the stats, since you start ahead.
      const starter = { games: starters.length, wins: starters.filter((g) => g.won).length };
      const joined = user.createdAt ? new Date(user.createdAt).getTime() : null;
      // Heads Will Roll: best score and which exhibits they've collected
      // (from their saved progress). Only ids and dates - the page decides
      // what a visitor may see of each.
      const hwr = saved.hwr;
      // Unlocks: ids and dates only - the page hides secrets the visitor
      // hasn't found themselves.
      const unlocks = Object.entries(saved.unlocks ?? {}).map(([id, e]) => ({ id, at: e.at })).sort((a, b) => b.at.localeCompare(a.at));
      const museum = {
        best: hwr?.best ?? 0,
        exhibits: Object.entries(hwr?.exhibits ?? {}).map(([id, e]) => ({ id, at: e.at })).sort((a, b) => b.at.localeCompare(a.at)),
      };
      res.json({ profile: { username: publicUser(user).username, joinedAt: joined, ...identityFrom(saved), plus: hasPlus(user), level: saved.level, toNext }, stats: await withCurrentNames(auth, profileStats(lines)), museum, puzzles, unlocks, starter });
    } catch (err) {
      console.error('GET /profiles/:username failed:', err.message);
      res.status(500).json({ error: 'Could not load that profile' });
    }
  });
  // Their games, newest first, from their side. Same paging as /me/games.
  profiles.get('/:username/games', async (req, res) => {
    if (!archive) return res.json({ games: [], next: null });
    try {
      const id = req.profileUser.id;
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const before = req.query.before != null && /^\d+$/.test(String(req.query.before)) ? Number(req.query.before) : null;
      const games = (await archive.listForUser(id, { limit, before, offRecord: offRecordParam(req), only: onlyParam(req) })).map((r) => summaryFor(r, id));
      res.json({ games: await withCurrentNames(auth, games), next: games.length === limit ? games[games.length - 1].endedAt : null });
    } catch (err) {
      console.error('GET /profiles/:username/games failed:', err.message);
      res.status(500).json({ error: 'Could not load those games' });
    }
  });
  // One game in full, for replay. The game is over, so everything (both
  // racks, any drawbacks) is shown, as on the game-over screen.
  profiles.get('/:username/games/:id', async (req, res) => {
    if (!archive || !/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(404).json({ error: 'game_not_found' });
    try {
      const record = await archive.getForUser(req.profileUser.id, req.params.id);
      if (!record) return res.status(404).json({ error: 'game_not_found' });
      res.json({ game: await withCurrentNames(auth, detailFor(record, req.profileUser.id)) });
    } catch (err) {
      console.error('GET /profiles/:username/games/:id failed:', err.message);
      res.status(500).json({ error: 'Could not load that game' });
    }
  });
  app.use('/profiles', profiles);

  // Bot profiles: /bots/<id> - every saved game a bot played (against
  // signed-in players, and in the Film Room against other bots), with the
  // same stats as a player's profile. Public, like profiles.
  const BOTS = [...OPPONENTS, WINNY];
  const bots = express.Router();
  bots.use(cors());
  bots.param('botId', (req, res, next, id) => {
    req.bot = BOTS.find((b) => b.id === id);
    if (!req.bot) return res.status(404).json({ error: 'No bot by that name' });
    next();
  });
  bots.get('/:botId', async (req, res) => {
    try {
      const lines = archive ? await archive.linesForBot(req.bot.id) : [];
      res.json({ bot: { id: req.bot.id, name: req.bot.name }, stats: await withCurrentNames(auth, profileStats(lines)) });
    } catch (err) {
      console.error('GET /bots/:botId failed:', err.message);
      res.status(500).json({ error: 'Could not load that bot' });
    }
  });
  bots.get('/:botId/games', async (req, res) => {
    if (!archive) return res.json({ games: [], next: null });
    try {
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
      const before = req.query.before != null && /^\d+$/.test(String(req.query.before)) ? Number(req.query.before) : null;
      const games = (await archive.listForBot(req.bot.id, { limit, before, offRecord: false, only: onlyParam(req) })).map((r) => summaryForSeat(r, botSeatOf(r, req.bot.id)));
      res.json({ games: await withCurrentNames(auth, games), next: games.length === limit ? games[games.length - 1].endedAt : null });
    } catch (err) {
      console.error('GET /bots/:botId/games failed:', err.message);
      res.status(500).json({ error: 'Could not load those games' });
    }
  });
  app.use('/bots', bots);
}
