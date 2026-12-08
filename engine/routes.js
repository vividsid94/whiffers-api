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

import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { Readable } from 'node:stream';
import { isAuthOrigin } from '../auth/auth.js';
import { getRequestUser } from '../auth/mount.js';
import { GO_SERVICE_URL, goHeaders } from '../rules/boardRequest.js';
import { isAllowedOrigin } from '../games/routes.js';
import { ENGINE_CALLS, meetsGate } from './gates.js';

// Long enough for a 500-game Sandbox series.
const RELAY_TIMEOUT_MS = 5 * 60 * 1000;

// Per person (signed in) or address (guest), per 10 minutes. Simulations
// are the heavy ones; analysis and the solver fire once per move or so.
const WINDOW_MS = 10 * 60 * 1000;
const LIMITS = { 'simulate-series': 30, 'champ-moves': 60, 'endgame-run': 60 };
const DEFAULT_LIMIT = 600;

const SIGN_IN_REASONS = {
  endgamePuzzles: 'Sign in to play Endgame puzzles',
  endgameSolver: 'Sign in to use the endgame solver',
  askWally: 'Sign in to ask Wally',
  analysis: 'Sign in to use Analysis',
  sandbox: 'Sign in to use the Sandbox',
  bringItToBoard: 'Sign in to play Bring It to the Board',
};

// opts.auth: Better Auth (null = nobody is ever signed in).
// opts.goUrl / opts.fetchImpl: for tests.
export function createEngineRouter({ auth = null, goUrl = GO_SERVICE_URL, fetchImpl = fetch, rateLimits = true } = {}) {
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

  router.post('/:call', async (req, res, next) => {
    const { call } = req.params;
    const gates = ENGINE_CALLS[call];
    if (!gates) return res.status(404).json({ error: 'unknown_call' });
    const gate = gates.includes(req.query.for) ? req.query.for : gates[0];
    req.engineUser = await userFor(req);
    if (!meetsGate(gate, req.engineUser)) {
      return res.status(401).json({ error: 'sign_in_required', gate, reason: SIGN_IN_REASONS[gate] ?? 'Sign in to use this' });
    }
    if (!rateLimits) return next();
    return limiterFor(call)(req, res, next);
  }, async (req, res) => {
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
      if (!res.headersSent && !res.destroyed) res.status(controller.signal.aborted ? 504 : 502).json({ error: 'engine_unavailable' });
      console.error(`[engine] ${req.params.call} unreachable:`, err.message);
      return;
    }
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
