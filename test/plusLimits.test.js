// Whiffers+ on the server (PAYMENTS_PLAN.md Phase 4): the 'plus' gate, the
// daily allowances (free vs Whiffers+, CSW always free), Sandbox games per
// run, a failed call not counting, Lane Iso's replies kept to Whiffers+,
// and 3 vs 10 games at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createEngineRouter } = await import('../engine/routes.js');
const { createMemoryUsage } = await import('../engine/usage.js');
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

async function start({ failCall = null } = {}) {
  const seen = [];
  const go = express();
  go.use(express.text({ type: '*/*' }));
  go.post('/:call', (req, res) => {
    seen.push({ call: req.params.call, body: JSON.parse(req.body || '{}') });
    if (req.params.call === failCall) return res.status(500).json({ error: 'boom' });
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

const position = (n, more = {}) => ({ board: [['', 'A', String(n)]], rack: 'RETAINS', unseen: 'ABC', lexicon: 'NWL23', ...more });

test('Analysis: 5 positions a day free, then refused with an upgrade; Whiffers+ keeps going', async () => {
  const srv = await start();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await srv.call('/analyze?for=analysis', position(i), 'u-free')).status, 200);
    const sixth = await srv.call('/analyze?for=analysis', position(5), 'u-free');
    assert.equal(sixth.status, 429);
    const body = await sixth.json();
    assert.equal(body.error, 'daily_limit');
    assert.equal(body.limit, 5);
    assert.equal(body.upgrade, true);
    assert.match(body.reason, /5 positions/);
    // The same positions again are free: more iterations, your own move, the
    // rack in another order.
    assert.equal((await srv.call('/analyze', position(0, { moves: [{ tiles: [] }], iterations: 1000 }), 'u-free')).status, 200);
    assert.equal((await srv.call('/analyze', position(3, { rack: 'SNIATER' }), 'u-free')).status, 200);
    // So is a new position without the win chances.
    assert.equal((await srv.call('/analyze', position(6, { repliesOnly: true }), 'u-free')).status, 200);
    assert.equal((await srv.call('/analyze', position(6), 'u-free')).status, 429);

    for (let i = 0; i < 8; i++) assert.equal((await srv.call('/analyze', position(i), 'u-plus')).status, 200);
    // A lapsed plan is free.
    for (let i = 0; i < 5; i++) await srv.call('/analyze', position(i), 'u-lapsed');
    assert.equal((await srv.call('/analyze', position(5), 'u-lapsed')).status, 429);
    assert.equal((await srv.call('/analyze', position(0))).status, 401);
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
    assert.match(body.reason, /^Collins games get 5 Endgame puzzles a day, even with Whiffers\+/);
    // The day's NWL positions don't use up the Collins ones.
    for (let i = 0; i < 6; i++) await srv.call('/analyze', position(i), 'u-plus');
    for (let i = 0; i < 5; i++) assert.equal((await srv.call('/analyze', position(i, { rack: 'CSW', lexicon: 'CSW24' }), 'u-plus')).status, 200);
    assert.equal((await srv.call('/analyze', position(5, { rack: 'CSW', lexicon: 'CSW24' }), 'u-plus')).status, 429);
    // Without Whiffers+ it isn't offered for one either: it wouldn't help.
    for (let i = 0; i < 5; i++) await srv.call('/analyze', position(i, { lexicon: 'CSW24' }), 'u-free');
    const free = await (await srv.call('/analyze', position(5, { lexicon: 'CSW24' }), 'u-free')).json();
    assert.equal(free.upgrade, false);
    assert.match(free.reason, /More tomorrow/);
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
  const srv = await start({ failCall: 'analyze' });
  try {
    for (let i = 0; i < 7; i++) assert.equal((await srv.call('/analyze', position(1), 'u-free')).status, 500)
    for (let i = 0; i < 7; i++) assert.equal((await srv.call('/analyze', position(i), 'u-free')).status, 500);
  } finally { srv.close(); }
});

test('Lane Iso and Worst case: Whiffers+ only, whatever the browser asks for', async () => {
  const srv = await start();
  try {
    await srv.call('/analyze', position(1, { withReplies: true }), 'u-free');
    assert.equal(srv.seen.at(-1).body.withReplies, false);
    assert.equal(srv.seen.at(-1).body.rack, 'RETAINS');
    await srv.call('/analyze', position(1), 'u-plus');
    assert.equal(srv.seen.at(-1).body.withReplies, true);

    assert.equal((await srv.call('/worst-case', {})).status, 401);
    const free = await srv.call('/worst-case', {}, 'u-free');
    assert.equal(free.status, 403);
    assert.equal((await free.json()).error, 'plus_required');
    assert.equal((await srv.call('/worst-case', {}, 'u-plus')).status, 200);
    // The calls these replaced are gone.
    for (const old of ['bulk-move-gen', 'champ-moves', 'defense-sim', 'lane-isolation']) {
      assert.equal((await srv.call(`/${old}`, {}, 'u-plus')).status, 404);
    }
  } finally { srv.close(); }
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
