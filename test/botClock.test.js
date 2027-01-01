// Bot games' server clock (games/botClock.js): your time is charged only on
// your turn, the game ends on time with or without a tab open, and overtime
// costs points on the saved result.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMemoryArchive } = await import('../games/archive.js');
const { finishTimedOutGames } = await import('../games/abandoned.js');
const { settleClock, endOnTime, isOutOfTime, parseClockSettings } = await import('../games/botClock.js');
const { MINUTE } = await import('../mp/clock.js');

const USER = { id: 'u-sid', name: 'Sid', username: 'sid', displayUsername: 'Sid' };
const fakeAuth = {
  api: { getSession: async ({ headers }) => (headers.get('x-test-user') ? { user: USER } : null) },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function startServer() {
  const pool = createFakePool();
  const archive = createMemoryArchive();
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Test-User': 'u-sid' }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  // A game where you move first, so nothing needs Wally (Go).
  const myGame = async (opts = {}) => {
    for (let i = 0; i < 40; i++) {
      const g = await post('', { mode: 'classic', opponentId: 'wally', ...opts });
      if (!g.body.state.botPending) return g.body;
      pool.rows.get(g.body.gameId).status = 'ended'; // set aside: doesn't count toward the 3-game cap
    }
    throw new Error('no game where the player moves first');
  };
  // Pretend your turn started `minutes` ago.
  const backdate = (id, minutes) => { pool.rows.get(id).state.clock.turnStartedAt -= minutes * MINUTE; };
  return { pool, archive, post, myGame, backdate, close: () => server.close() };
}

const moveBody = (version, n = 1) => ({ clientMoveId: `00000000-0000-4000-8000-00000000000${n}`, expectedVersion: version, deferBot: true });

test('clock settings: defaults 20 minutes + 1 overtime, bad values refused', () => {
  assert.deepEqual(parseClockSettings({}), { minutes: 20, overtimeMinutes: 1 });
  assert.deepEqual(parseClockSettings({ minutes: 10, overtimeMinutes: 0 }), { minutes: 10, overtimeMinutes: 0 });
  assert.equal(parseClockSettings({ overtimeMinutes: 4 }), null);
  assert.equal(parseClockSettings({ minutes: 0 }), null);
});

test('a new game sends your clock; it runs on your turn only', async () => {
  const srv = await startServer();
  try {
    const g = await srv.myGame({ overtimeMinutes: 2 });
    assert.equal(g.state.clock.initialMs, 20 * MINUTE);
    assert.equal(g.state.clock.overtimeMs, 2 * MINUTE);
    assert.equal(g.state.clock.running, true);
    srv.backdate(g.gameId, 3);
    const pass = await srv.post(`/${g.gameId}/pass`, { token: g.token, ...moveBody(g.state.version) });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    // Charged ~3 minutes for that pass; Wally's turn now, so it's stopped.
    const left = pass.body.state.clock.player1Ms;
    assert.ok(left <= 17 * MINUTE && left > 16.9 * MINUTE, `left ${left}`);
    assert.equal(pass.body.state.clock.running, false);
  } finally { srv.close(); }
});

test('Wally\'s turns are never charged to you', () => {
  const t0 = 1_000_000;
  const before = { currentPlayer: 2, ended: false, clock: { initialMs: 20 * MINUTE, overtimeMs: MINUTE, remaining: { 1: 15 * MINUTE, 2: 20 * MINUTE }, turnStartedAt: t0 } };
  const after = { ...before, currentPlayer: 1 };
  const settled = settleClock(before, after, t0 + 5 * MINUTE); // Wally took 5 minutes
  assert.equal(settled.clock.remaining[1], 15 * MINUTE);
  assert.equal(settled.clock.remaining[2], 15 * MINUTE); // his own clock, for show
  // He can't run out: it stops at zero.
  assert.equal(settleClock(before, after, t0 + 50 * MINUTE).clock.remaining[2], 0);
  assert.equal(settled.clock.turnStartedAt, t0 + 5 * MINUTE);
});

test('a move after your time ran out is a loss on time', async () => {
  const srv = await startServer();
  try {
    const g = await srv.myGame({ overtimeMinutes: 1 });
    srv.backdate(g.gameId, 22); // 20 minutes + 1 overtime, and then some
    const pass = await srv.post(`/${g.gameId}/pass`, { token: g.token, ...moveBody(g.state.version) });
    assert.equal(pass.status, 410);
    assert.equal(pass.body.state.endReason, 'timeout');
    assert.equal(pass.body.state.final.winner, 'bot');
  } finally { srv.close(); }
});

test('the sweep ends games on time with no tab open, and saves them', async () => {
  const srv = await startServer();
  try {
    const out = await srv.myGame({ overtimeMinutes: 0 });
    const still = await srv.myGame();
    srv.backdate(out.gameId, 21);
    srv.backdate(still.gameId, 5);
    assert.equal(await finishTimedOutGames(srv.pool, srv.archive), 1);
    assert.equal(srv.pool.rows.get(out.gameId).state.endReason, 'timeout');
    assert.equal(srv.pool.rows.get(still.gameId).status, 'active');
    await new Promise((r) => setTimeout(r, 20));
    const lines = await srv.archive.linesForUser('u-sid');
    assert.deepEqual(lines.map((l) => [l.endReason, l.result]), [['timeout', 'loss']]);
    assert.equal(await finishTimedOutGames(srv.pool, srv.archive), 0);
  } finally { srv.close(); }
});

test('opening a game after time ran out shows it ended on time', async () => {
  const srv = await startServer();
  try {
    const g = await srv.myGame({ overtimeMinutes: 0 });
    srv.backdate(g.gameId, 25);
    const load = await srv.post(`/${g.gameId}/load`, { token: g.token });
    assert.equal(load.body.state.ended, true);
    assert.equal(load.body.state.endReason, 'timeout');
  } finally { srv.close(); }
});

test('overtime costs 10 points per started minute on the final score', () => {
  const t0 = 1_000_000;
  const state = {
    currentPlayer: 1, ended: false, endReason: null, scores: { 1: 300, 2: 280 },
    clock: { initialMs: 20 * MINUTE, overtimeMs: 3 * MINUTE, remaining: { 1: 0, 2: 20 * MINUTE }, turnStartedAt: t0 },
  };
  // 90 seconds into overtime: not out yet, 2 started minutes over.
  assert.equal(isOutOfTime(state, t0 + 90_000), false);
  const ended = settleClock(state, { ...state, ended: true, endReason: 'wentOut', final: { player1Score: 300, player2Score: 280, winner: 'player' } }, t0 + 90_000);
  assert.equal(ended.final.player1Score, 280);
  assert.deepEqual(ended.final.overtimePenalty, { 1: 20, 2: 0 });
  assert.equal(ended.clock.turnStartedAt, null);
  // A tie after the penalty isn't a win any more.
  assert.notEqual(ended.final.winner, 'player');
  // Out past the overtime: a timeout, penalty included.
  // Caught a minute late, it's still only the 3 overtime minutes you picked.
  const timedOut = endOnTime(state, t0 + 4 * MINUTE);
  assert.equal(timedOut.endReason, 'timeout');
  assert.equal(timedOut.final.player1Score, 300 - 30);
  // No overtime picked: no penalty, however late the sweep is.
  const noOt = { ...state, clock: { ...state.clock, overtimeMs: 0 } };
  assert.equal(endOnTime(noOt, t0 + 2_000).final.overtimePenalty, undefined);
});
