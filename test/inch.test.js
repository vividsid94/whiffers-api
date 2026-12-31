// Inch on the server (games/inch.js): moves scored by how close their
// equity rank is to 15th-best, for you and for Wally. Go is stubbed with a
// made-up candidate list, so these run offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { computeInchScore, computeInchRank, runInchBotTurn } = await import('../games/inch.js');
const { createState, applyHumanPlay, applyPass } = await import('../games/engine.js');
const { GO_SERVICE_URL } = await import('../rules/boardRequest.js');

// 40 exchange candidates, best first; `exchangeAt` (0-based) is an exchange
// of exactly `letters`.
function goCandidates(letters, exchangeAt, rack) {
  return Array.from({ length: 40 }, (_, i) => ({
    isExchange: true,
    totalValue: 100 - i,
    tiles: (i === exchangeAt ? letters : [rack[i % rack.length]]).map((letter) => ({ letter, isNew: false })),
  }));
}

// Go answers with whatever `answer()` gives; everything else is real fetch.
function stubGo(answer) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(GO_SERVICE_URL)) {
      return new Response(JSON.stringify({ moves: answer(JSON.parse(init.body)) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return real(url, init);
  };
  return () => { globalThis.fetch = real; };
}

test('the Inch score: 50 at rank 15, nothing better than that, 2 off a rank after', () => {
  assert.equal(computeInchScore(14), 0);
  assert.equal(computeInchScore(15), 50);
  assert.equal(computeInchScore(18), 44);
  assert.equal(computeInchScore(40), 0);
  assert.equal(computeInchScore(null), 0);
  // Ties share the best rank.
  const c = [{ totalValue: 10 }, { totalValue: 8 }, { totalValue: 8 }, { totalValue: 5 }];
  assert.equal(computeInchRank(c, c[2]), 2);
  assert.equal(computeInchRank(c, c[3]), 4);
});

test('an Inch game: always Wally, and your exchange scores by its rank', async () => {
  const pool = createFakePool();
  const app = express();
  app.use('/games', createGamesRouter(pool, {}));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  let restore = () => {};
  try {
    let g;
    for (let i = 0; i < 40; i++) {
      g = (await post('', { mode: 'inch', opponentId: 'diana' })).body;
      if (!g.state.botPending) break;
    }
    assert.equal(g.state.mode, 'inch');
    assert.equal(g.state.opponentId, 'wally');
    if (g.state.botPending) return; // never won the toss
    const letters = g.state.myRack.slice(0, 2);
    restore = stubGo(() => goCandidates(letters, 14, g.state.myRack)); // rank 15
    const ex = await post(`/${g.gameId}/exchange`, {
      token: g.token, tiles: letters, clientMoveId: '00000000-0000-4000-8000-000000000001', expectedVersion: g.state.version, deferBot: true,
    });
    assert.equal(ex.status, 200, JSON.stringify(ex.body));
    assert.equal(ex.body.human.score, 50);
    assert.equal(ex.body.human.inchRank, 15);
    assert.equal(ex.body.afterHuman.scores.player1, 50);
    // A scoring exchange isn't a scoreless turn.
    assert.equal(ex.body.afterHuman.scorelessRun, 0);
  } finally { restore(); server.close(); }
});

test('Wally\'s Inch turn: a rank around 18th, scored by the same rule', async () => {
  const pool = createFakePool();
  const app = express();
  app.use('/games', createGamesRouter(pool, {}));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  let restore = () => {};
  try {
    const g = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ mode: 'inch' }) }).then((r) => r.json());
    const state = { ...pool.rows.get(g.gameId).state, currentPlayer: 2 };
    const rack = state.racks[2];
    restore = stubGo(() => goCandidates([rack[0]], 17, rack));
    const next = await runInchBotTurn(state, () => 0.5); // target exactly 18
    const entry = next.history.at(-1);
    assert.equal(entry.player, 2);
    assert.equal(entry.inchRank, 18);
    assert.equal(entry.score, 44);
    assert.equal(next.scores[2], 44);
  } finally { restore(); server.close(); }
});

test('Leftover tiles count for nothing in Inch, whoever goes out or passes it out', () => {
  // You go out with Wally holding BGHNQ (Kevin's game: that gave +40).
  const board = Array.from({ length: 15 }, () => Array(15).fill(0));
  board[7][7] = 'A';
  const base = {
    ...createState({ mode: 'inch', lexicon: 'NWL23', opponentId: 'wally', bag: [], firstPlayer: 1 }),
    board, bag: [], racks: { 1: ['T'], 2: [...'BGHNQ'] }, scores: { 1: 382, 2: 390 }, currentPlayer: 1, scorelessRun: 0,
  };
  const goOut = (mode) => applyHumanPlay({ ...base, mode }, [{ row: 7, col: 8, letter: 'T', isBlank: false }], () => true, { score: 0 });
  const out = goOut('inch');
  assert.equal(out.endReason, 'wentOut');
  assert.deepEqual([out.final.player1Score, out.final.player2Score, out.final.winner], [382, 390, 'bot']);
  assert.equal(goOut('classic').final.player1Score, 422);

  const passed = applyPass({ ...base, scorelessRun: 5 }, 1);
  assert.equal(passed.endReason, 'sixScoreless');
  assert.deepEqual([passed.final.player1Score, passed.final.player2Score], [382, 390]);
});
