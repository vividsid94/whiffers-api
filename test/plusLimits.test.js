// Whiffers+ on the server (PAYMENTS_PLAN.md Phase 4): the 'plus' gate, the
// daily allowances (free vs Whiffers+, CSW always free), Sandbox games per
// run, a failed call not counting, lane isolation matched on the server,
// and 3 vs 10 games at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createEngineRouter } = await import('../engine/routes.js');
const { createMemoryUsage } = await import('../engine/usage.js');
const { laneResult, parseLane } = await import('../engine/lane.js');
const { createSlots, maxGamesFor } = await import('../games/slots.js');

const USERS = {
  'u-free': { id: 'u-free', username: 'freddie' },
  'u-plus': { id: 'u-plus', username: 'paula', plan: 'plus', planUntil: null },
  'u-lapsed': { id: 'u-lapsed', username: 'larry', plan: 'plus', planUntil: '2020-01-01T00:00:00Z' },
};
const fakeAuth = {
  api: { getSession: async ({ headers }) => { const u = USERS[headers.get('x-test-user')]; return u ? { user: u } : null; } },
  $context: Promise.resolve({ adapter: { findOne: async ({ where }) => USERS[where[0].value] ?? null } }),
};

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });

// iterationDetails for bulk-move-gen: replies along row 7, and one vertical.
const DETAILS = [
  { opponentMove: { score: 30, tiles: [{ row: 7, col: 3, letter: 'A', isNew: true }, { row: 7, col: 4, letter: 'T', isNew: true }] } },
  { opponentMove: { score: 12, tiles: [{ row: 7, col: 5, letter: 'O', isNew: true }, { row: 7, col: 6, letter: 'N', isNew: true }] } },
  { opponentMove: { score: 40, tiles: [{ row: 6, col: 2, letter: 'Q', isNew: true }, { row: 7, col: 2, letter: 'I', isNew: true }] } },
  { opponentMove: null },
];

async function start({ failCall = null } = {}) {
  const seen = [];
  const go = express();
  go.use(express.text({ type: '*/*' }));
  go.post('/:call', (req, res) => {
    seen.push({ call: req.params.call, body: JSON.parse(req.body || '{}') });
    if (req.params.call === failCall) return res.status(500).json({ error: 'boom' });
    if (req.params.call === 'bulk-move-gen') return res.json({ iterationDetails: DETAILS });
    return res.json({ ok: true });
  });
  const goServer = await listen(go);
  const app = express();
  app.use('/engine', createEngineRouter({ auth: fakeAuth, usage: createMemoryUsage(), goUrl: `http://127.0.0.1:${goServer.address().port}`, rateLimits: false }));
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}/engine`;
  const call = (path, body, user = null) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', ...(user ? { 'X-Test-User': user } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { seen, call, close: () => { server.close(); goServer.close(); } };
}

test('Ask Wilma: 5 a day free, then refused with an upgrade; Whiffers+ keeps going', async () => {
  const srv = await start();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await srv.call('/champ-moves?for=askWilma', { lexicon: 'NWL23' }, 'u-free')).status, 200);
    const sixth = await srv.call('/champ-moves?for=askWilma', { lexicon: 'NWL23' }, 'u-free');
    assert.equal(sixth.status, 429);
    const body = await sixth.json();
    assert.equal(body.error, 'daily_limit');
    assert.equal(body.limit, 5);
    assert.equal(body.upgrade, true);
    assert.match(body.reason, /5 Ask Wilma/);
    // Wilma's defense column isn't counted.
    assert.equal((await srv.call('/defense-sim?for=askWilma', {}, 'u-free')).status, 200);
    // An old browser asking "for askWally" still lands on Wilma's allowance.
    assert.equal((await srv.call('/champ-moves?for=askWally', {}, 'u-free')).status, 429);

    for (let i = 0; i < 8; i++) assert.equal((await srv.call('/champ-moves?for=askWilma', { lexicon: 'NWL23' }, 'u-plus')).status, 200);
    // A lapsed plan is free.
    for (let i = 0; i < 5; i++) await srv.call('/champ-moves', {}, 'u-lapsed');
    assert.equal((await srv.call('/champ-moves', {}, 'u-lapsed')).status, 429);
  } finally { srv.close(); }
});

test('CSW games get the free allowance even on Whiffers+, with no upgrade offered', async () => {
  const srv = await start();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await srv.call('/endgame-run?for=endgamePuzzles', { lexicon: 'CSW24' }, 'u-plus')).status, 200);
    const res = await srv.call('/endgame-run?for=endgamePuzzles', { lexicon: 'CSW24' }, 'u-plus');
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.upgrade, false);
    assert.match(body.reason, /More tomorrow/);
    // NWL puzzles have no limit on Whiffers+.
    for (let i = 0; i < 10; i++) assert.equal((await srv.call('/endgame-run?for=endgamePuzzles', { lexicon: 'NWL23' }, 'u-plus')).status, 200);
    // Solving a puzzle isn't counted, only starting one.
    for (let i = 0; i < 8; i++) assert.equal((await srv.call('/solve-endgame-exact?for=endgamePuzzles', {}, 'u-free')).status, 200);
  } finally { srv.close(); }
});

test('Sandbox: 50 games per run free, 500 on Whiffers+; Bring It to the Board isn\'t counted', async () => {
  const srv = await start();
  try {
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 51 }, 'u-free')).status, 403);
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 50 }, 'u-free')).status, 200);
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 500 }, 'u-plus')).status, 200);
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 501 }, 'u-plus')).status, 403);
    for (let i = 0; i < 4; i++) await srv.call('/simulate-series?for=sandbox', { games: 10 }, 'u-free');
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 10 }, 'u-free')).status, 429);
    assert.equal((await srv.call('/simulate-series?for=bringItToBoard', { games: 10 }, 'u-free')).status, 200);
  } finally { srv.close(); }
});

test('a call the move generator fails isn\'t counted', async () => {
  const srv = await start({ failCall: 'champ-moves' });
  try {
    for (let i = 0; i < 7; i++) assert.equal((await srv.call('/champ-moves', {}, 'u-free')).status, 500);
  } finally { srv.close(); }
});

test('lane isolation: Whiffers+ only, matched on the server', async () => {
  const srv = await start();
  try {
    const lane = { mode: 'row', index: 7 };
    assert.equal((await srv.call('/lane-isolation', { lane })).status, 401);
    const free = await srv.call('/lane-isolation', { lane }, 'u-free');
    assert.equal(free.status, 403);
    assert.equal((await free.json()).error, 'plus_required');

    const res = await srv.call('/lane-isolation', { lane, iterations: 5000, board: [], tilePool: 'ABC', lexicon: 'NWL23' }, 'u-plus');
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.matchCount, 2); // the vertical one has 1 tile in row 7
    assert.equal(out.totalIterations, 4);
    assert.equal(out.averageScore, 21);
    assert.deepEqual(out.sample.map((t) => t.col), [5, 6]);
    assert.equal(srv.seen.at(-1).call, 'bulk-move-gen');
    assert.equal(srv.seen.at(-1).body.iterations, 1000); // capped
    assert.equal(srv.seen.at(-1).body.includeMoveDetails, true);

    assert.equal((await srv.call('/lane-isolation', { lane: { mode: 'row', index: 99 } }, 'u-plus')).status, 400);
  } finally { srv.close(); }
});

test('lane matching: exact cells, columns and a score floor', () => {
  const cells = parseLane({ mode: 'cells', cells: [{ row: 7, col: 3 }, { row: 7, col: 4 }] });
  assert.equal(laneResult(DETAILS, cells).matchCount, 1);
  assert.equal(laneResult(DETAILS, parseLane({ mode: 'column', index: 2 })).matchCount, 1);
  assert.equal(laneResult(DETAILS, parseLane({ mode: 'row', index: 7 }), 20).matchCount, 1);
  assert.equal(parseLane({ mode: 'cells', cells: [] }), null);
});

test('games at once: 3 free, 10 on Whiffers+', async () => {
  assert.equal(maxGamesFor(USERS['u-free']), 3);
  assert.equal(maxGamesFor(USERS['u-plus']), 10);
  assert.equal(maxGamesFor(USERS['u-lapsed']), 3);
  const games = (n) => Array.from({ length: n }, () => ({ status: 'active' }));
  const mpStore = { listForUser: async (id) => (id === 'u-plus' ? games(5) : games(3)) };
  const slots = createSlots({ mpStore, auth: fakeAuth });
  assert.equal(await slots.isFull('u-free'), true);
  assert.equal(await slots.isFull('u-plus'), false);
  assert.equal(await slots.maxFor('u-plus'), 10);
});
