// Server-side gates for the move generator's expensive calls (GATING_PLAN.md).
// The browser used to call these straight on the Go service, so the
// "Sign in" gates were only buttons: anyone could call Go directly. Now the
// browser calls POST /engine/<call>?for=<feature> here instead; this checks
// the feature's gate (gates.js) against the sign-in cookie, rate-limits per
// person, and relays the request to Go with the internal key. Once Railway's
// INTERNAL_API_KEY is set on Go too, Go refuses these calls from anyone else.
//
// The response (status, JSON or a streamed body - the endgame solver
// streams its progress) is passed straight back.
//
// Whiffers+ (PAYMENTS_PLAN.md): gates may need 'plus'; some features have a
// daily allowance (gates.js DAILY, counted in engine/usage.js), refused with
// 429 { error: 'daily_limit' }; a Sandbox run has a games-per-run ceiling.
// Lane isolation (/engine/lane-isolation) runs the simulation and matches
// the lane here, returning only the result (engine/lane.js).

import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { Readable } from 'node:stream';
import { isAuthOrigin } from '../auth/auth.js';
import { getRequestUser } from '../auth/mount.js';
import { GO_SERVICE_URL, goHeaders } from '../rules/boardRequest.js';
import { isAllowedOrigin } from '../games/routes.js';
import { ENGINE_CALLS, meetsGate, DAILY, SANDBOX_GAMES, tierFor } from './gates.js';
import { hasPlus } from '../auth/plan.js';
import { createMemoryUsage } from './usage.js';
import { parseLane, laneResult, MAX_LANE_ITERATIONS } from './lane.js';

// Long enough for a 500-game Sandbox series.
const RELAY_TIMEOUT_MS = 5 * 60 * 1000;

// Per person (signed in) or address (guest), per 10 minutes. Simulations
// are the heavy ones; analysis and the solver fire once per move or so.
const WINDOW_MS = 10 * 60 * 1000;
const LIMITS = { 'simulate-series': 30, 'champ-moves': 60, 'endgame-run': 60, 'lane-isolation': 60 };
const DEFAULT_LIMIT = 600;

const SIGN_IN_REASONS = {
  endgamePuzzles: 'Sign in to play Endgame puzzles',
  endgameSolver: 'Sign in to use the endgame solver',
  askWally: 'Sign in to ask Wally',
  analysis: 'Sign in to use Analysis',
  sandbox: 'Sign in to use the Sandbox',
  bringItToBoard: 'Sign in to play Bring It to the Board',
  askWilma: 'Sign in to ask Wilma',
  defense: 'Defensive metrics come with Whiffers+',
};

// What a day's allowance is called, for the refusal ("today's 5 ...").
const DAILY_NOUNS = { askWilma: 'Ask Wilma runs', endgamePuzzles: 'Endgame puzzles', sandbox: 'Sandbox runs' };

function dailyLimitBody(gate, limit, tier, user) {
  // Free: Whiffers+ lifts it. Whiffers+ at its fair-use ceiling, or on a CSW
  // game (free allowance): just tomorrow.
  const upgrade = tier === 'free' && !hasPlus(user);
  return {
    error: 'daily_limit',
    gate,
    limit,
    upgrade,
    reason: upgrade
      ? `You've used today's ${limit} ${DAILY_NOUNS[gate]}. Whiffers+ has no daily limit.`
      : `That's today's ${limit} ${DAILY_NOUNS[gate]}. More tomorrow.`,
  };
}

const parseBody = (text) => { try { const b = JSON.parse(text); return b && typeof b === 'object' ? b : {}; } catch { return {}; } };

// opts.auth: Better Auth (null = nobody is ever signed in).
// opts.usage: the daily counts (engine/usage.js; Postgres in production).
// opts.dailyLimits: false turns the allowances off (tests of other things).
// opts.goUrl / opts.fetchImpl: for tests.
export function createEngineRouter({ auth = null, usage = createMemoryUsage(), dailyLimits = true, goUrl = GO_SERVICE_URL, fetchImpl = fetch, rateLimits = true } = {}) {
  const router = express.Router();

  // Cookies only from the Whiffers sites (as for /games).
  router.use(cors((req, cb) => {
    const origin = req.get('Origin');
    const creds = isAuthOrigin(origin);
    cb(null, {
      origin: creds || isAllowedOrigin(origin) ? (origin || true) : false,
      credentials: creds,
      allowedHeaders: ['Content-Type'],
      methods: ['POST'],
    });
  }));

  // Sent as text/plain (no CORS preflight); relayed as-is.
  router.use(express.text({ type: '*/*', limit: '2mb' }));

  async function userFor(req) {
    if (!auth) return null;
    const origin = req.get('Origin');
    if (origin && !isAuthOrigin(origin)) return null; // see games/routes.js signedInPlayer
    try { return await getRequestUser(auth, req); } catch { return null; }
  }

  const limiters = new Map();
  const limiterFor = (call) => {
    if (!limiters.has(call)) {
      limiters.set(call, rateLimit({
        windowMs: WINDOW_MS,
        limit: LIMITS[call] ?? DEFAULT_LIMIT,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator: (req) => (req.engineUser ? `u:${req.engineUser.id}` : `ip:${req.ip}`),
        message: { error: 'too_many_requests', reason: 'Slow down a little - try again in a few minutes' },
      }));
    }
    return limiters.get(call);
  };

  // The gate (sign-in or Whiffers+), the rate limit, and the day's allowance.
  const check = (gatesFor) => async (req, res, next) => {
    const { call } = req.params;
    const gates = gatesFor(call);
    if (!gates) return res.status(404).json({ error: 'unknown_call' });
    const gate = gates.includes(req.query.for) ? req.query.for : gates[0];
    req.engineUser = await userFor(req);
    if (!meetsGate(gate, req.engineUser)) {
      const plusOnly = !!req.engineUser;
      return res.status(plusOnly ? 403 : 401).json({
        error: plusOnly ? 'plus_required' : 'sign_in_required',
        gate,
        reason: SIGN_IN_REASONS[gate] ?? 'Sign in to use this',
      });
    }
    const afterRate = async () => {
      if (!dailyLimits || !req.engineUser) return next();
      const body = parseBody(req.body);
      const tier = tierFor(req.engineUser, body);
      if (gate === 'sandbox' && call === 'simulate-series' && Number(body.games) > SANDBOX_GAMES[tier]) {
        return res.status(403).json({ error: 'plus_required', gate, reason: `Up to ${SANDBOX_GAMES[tier]} games per run` });
      }
      const daily = DAILY[gate];
      if (!daily || daily.call !== call || daily[tier] == null) return next();
      try {
        if (await usage.take(req.engineUser.id, gate, daily[tier]) == null) {
          return res.status(429).json(dailyLimitBody(gate, daily[tier], tier, req.engineUser));
        }
      } catch (err) {
        console.error('[engine] usage count failed:', err.message);
        return res.status(503).json({ error: 'engine_unavailable' });
      }
      // Given back if the call fails (the relay below).
      req.usageTaken = gate;
      return next();
    };
    if (!rateLimits) return afterRate();
    return limiterFor(call)(req, res, afterRate);
  };

  const giveBack = (req) => {
    if (!req.usageTaken) return;
    const gate = req.usageTaken;
    req.usageTaken = null;
    usage.giveBack(req.engineUser.id, gate).catch((err) => console.error('[engine] usage give-back failed:', err.message));
  };

  // Lane isolation: bulk-move-gen with every reply's details, matched to the
  // lane here; only the result goes back.
  router.post('/lane-isolation', (req, res, next) => { req.params.call = 'lane-isolation'; next(); }, check(() => ['defense']), async (req, res) => {
    const body = parseBody(req.body);
    const lane = parseLane(body.lane);
    if (!lane) return res.status(400).json({ error: 'bad_lane' });
    const minScore = Number.isFinite(Number(body.minScore)) && body.minScore !== '' && body.minScore != null ? Number(body.minScore) : null;
    const iterations = Math.max(1, Math.min(MAX_LANE_ITERATIONS, Math.floor(Number(body.iterations) || 200)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const upstream = await fetchImpl(`${goUrl}/bulk-move-gen`, {
        method: 'POST',
        headers: goHeaders(),
        body: JSON.stringify({ board: body.board, tilePool: body.tilePool, iterations, includeMoveDetails: true, lexicon: body.lexicon }),
        signal: controller.signal,
      });
      if (!upstream.ok) return res.status(upstream.status).json({ error: 'engine_error' });
      const data = await upstream.json();
      return res.json(laneResult(data.iterationDetails, lane, minScore));
    } catch (err) {
      if (!res.headersSent && !res.destroyed) res.status(controller.signal.aborted ? 504 : 502).json({ error: 'engine_unavailable' });
      console.error('[engine] lane-isolation failed:', err.message);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  });

  router.post('/:call', check((call) => ENGINE_CALLS[call]), async (req, res) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    // The visitor gave up (closed the tab, cancelled): stop Go's work too.
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    let upstream;
    try {
      upstream = await fetchImpl(`${goUrl}/${req.params.call}`, {
        method: 'POST',
        headers: goHeaders(),
        body: typeof req.body === 'string' && req.body ? req.body : '{}',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      giveBack(req);
      if (!res.headersSent && !res.destroyed) res.status(controller.signal.aborted ? 504 : 502).json({ error: 'engine_unavailable' });
      console.error(`[engine] ${req.params.call} unreachable:`, err.message);
      return;
    }
    if (!upstream.ok) giveBack(req);
    res.status(upstream.status);
    const type = upstream.headers.get('content-type');
    if (type) res.set('Content-Type', type);
    if (!upstream.body) { clearTimeout(timer); res.end(); return; }
    const body = Readable.fromWeb(upstream.body);
    body.on('error', () => res.destroy());
    body.on('end', () => clearTimeout(timer));
    body.pipe(res);
  });

  return router;
}
