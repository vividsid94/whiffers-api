// The gated relay to the move generator (engine/): sign-in checked against
// gates.js, the internal key added, the response passed straight back.
// Go is a small fake server here.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createEngineRouter } = await import('../engine/routes.js');
const { GATES } = await import('../engine/gates.js');

const USERS = { 'u-sid': { id: 'u-sid', name: 'Sid', username: 'sid' } };
const fakeAuth = {
  api: { getSession: async ({ headers }) => { const u = USERS[headers.get('x-test-user')]; return u ? { user: u } : null; } },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function listen(app) {
  return new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
}

async function start({ rateLimits = false } = {}) {
  const seen = [];
  const go = express();
  go.use(express.text({ type: '*/*' }));
  go.post('/:call', (req, res) => {
    seen.push({ call: req.params.call, key: req.get('X-Internal-Key') ?? null, body: req.body });
    if (req.params.call === 'solve-endgame-exact') {
      res.type('application/x-ndjson');
      res.write('{"progress":1}\n');
      setTimeout(() => res.end('{"done":true}\n'), 20);
      return;
    }
    res.json({ ok: true, call: req.params.call });
  });
  const goServer = await listen(go);
  const app = express();
  app.use('/engine', createEngineRouter({ auth: fakeAuth, goUrl: `http://127.0.0.1:${goServer.address().port}`, rateLimits }));
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}/engine`;
  const call = (path, body, user = null) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', ...(user ? { 'X-Test-User': user } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { seen, call, close: () => { server.close(); goServer.close(); } };
}

test('guests are refused with the feature\'s sign-in reason; signed in goes through with the key', async () => {
  const srv = await start();
  const before = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'test-key';
  try {
    const guest = await srv.call('/simulate-series?for=sandbox', { games: 5 });
    assert.equal(guest.status, 401);
    const body = await guest.json();
    assert.equal(body.error, 'sign_in_required');
    assert.equal(body.gate, 'sandbox');
    assert.match(body.reason, /Sandbox/);
    assert.equal(srv.seen.length, 0);

    const ok = await srv.call('/simulate-series?for=sandbox', { games: 5 }, 'u-sid');
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, call: 'simulate-series' });
    assert.deepEqual(srv.seen[0], { call: 'simulate-series', key: 'test-key', body: '{"games":5}' });

    // Not one of the gated calls: not relayed at all.
    assert.equal((await srv.call('/generate-moves', {}, 'u-sid')).status, 404);
    assert.equal((await srv.call('/proxy', {}, 'u-sid')).status, 404);
  } finally {
    if (before === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = before;
    srv.close();
  }
});

test('a call shared by two features follows the gate it names', async () => {
  const srv = await start();
  const was = GATES.bringItToBoard;
  try {
    GATES.bringItToBoard = 'guest'; // as if Bring It were opened to guests
    assert.equal((await srv.call('/simulate-series?for=bringItToBoard', { games: 10 })).status, 200);
    assert.equal((await srv.call('/simulate-series?for=sandbox', { games: 10 })).status, 401);
    assert.equal((await srv.call('/simulate-series', { games: 10 })).status, 401); // default: the first (Sandbox)
    assert.equal((await srv.call('/simulate-series?for=analysis', { games: 10 })).status, 401); // not a sharer
  } finally { GATES.bringItToBoard = was; srv.close(); }
});

test('the endgame solver\'s streamed answer comes through whole', async () => {
  const srv = await start();
  try {
    const res = await srv.call('/solve-endgame-exact?for=endgameSolver', { board: [] }, 'u-sid');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /ndjson/);
    assert.equal(await res.text(), '{"progress":1}\n{"done":true}\n');
  } finally { srv.close(); }
});

test('simulations are rate-limited per person', async () => {
  const srv = await start({ rateLimits: true });
  try {
    let last;
    for (let i = 0; i < 31; i++) last = await srv.call('/simulate-series?for=sandbox', { games: 1 }, 'u-sid');
    assert.equal(last.status, 429);
    assert.equal((await last.json()).error, 'too_many_requests');
    // Other calls have their own allowance.
    assert.equal((await srv.call('/bulk-move-gen', {}, 'u-sid')).status, 200);
  } finally { srv.close(); }
});
