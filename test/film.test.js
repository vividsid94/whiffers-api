// Film Room (film/): two bots play a game here and the finished game is
// saved for both bots. The bots pass every turn here (no Go needed), so a
// game is six passes and over.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createFilmRouter } = await import('../film/routes.js');
const { createMemoryArchive } = await import('../games/archive.js');
const { applyPass } = await import('../games/engine.js');

const passEveryTurn = async (state) => ({ state: applyPass(state, state.currentPlayer), winny: null });

async function start(opts = {}) {
  const archive = createMemoryArchive();
  const app = express();
  app.use('/film', createFilmRouter({
    archive, rateLimits: false, run: passEveryTurn,
    getUser: (req) => (req.get('x-test-user') ? { id: req.get('x-test-user') } : null),
    ...opts,
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/film`;
  const call = (path, { method = 'GET', body, user = 'u1' } = {}) => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { server, archive, call };
}

async function untilDone(call, id) {
  for (let i = 0; i < 50; i++) {
    const body = await (await call(`/${id}`)).json();
    if (body.status !== 'running') return body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('film never finished');
}

test('a film game plays out and is saved for both bots', async () => {
  const { server, archive, call } = await start();
  try {
    const res = await call('', { method: 'POST', body: { bots: ['wally', 'winny'] } });
    assert.equal(res.status, 201);
    const { id } = await res.json();
    const done = await untilDone(call, id);
    assert.equal(done.status, 'done');
    assert.deepEqual(done.bots, { 1: 'wally', 2: 'winny' });
    assert.equal(done.events.length, 7); // the deal + six passes
    assert.equal(done.events[0].entry, null);
    assert.equal(done.events[6].entry.type, 'pass');
    assert.ok(done.final);

    const later = await (await call(`/${id}?after=4`)).json();
    assert.equal(later.from, 5);
    assert.equal(later.events.length, 2);

    const saved = await archive.getById(id);
    assert.equal(saved.source, 'film');
    assert.equal(saved.seats[1].botId, 'wally');
    assert.equal(saved.seats[2].botId, 'winny');
    assert.equal(saved.watchedBy, 'u1');

    // It counts for both bots' profiles, each from its own side.
    const [wally] = await archive.linesForBot('wally');
    const [winny] = await archive.linesForBot('winny');
    assert.equal(wally.opponent.botId, 'winny');
    assert.equal(winny.opponent.botId, 'wally');
    assert.equal(wally.you.score, winny.them.score);
    assert.equal((await archive.listForBot('winny')).length, 1);
    assert.equal((await archive.linesForBot('diana')).length, 0);
  } finally {
    server.close();
  }
});

test('signed in only, real bots only, and only your own games', async () => {
  const { server, call } = await start();
  try {
    assert.equal((await call('', { method: 'POST', body: { bots: ['wally', 'winny'] }, user: null })).status, 401);
    assert.equal((await call('', { method: 'POST', body: { bots: ['wally', 'nobody'] } })).status, 400);
    assert.equal((await call('', { method: 'POST', body: { bots: ['wally', 'allstar'] } })).status, 400);
    assert.equal((await call('', { method: 'POST', body: { bots: ['wally', 'wally'] } })).status, 400);
    const { id } = await (await call('', { method: 'POST', body: { bots: ['diana', 'wally'] } })).json();
    assert.equal((await call(`/${id}`, { user: 'u2' })).status, 404);
  } finally {
    server.close();
  }
});

test('one game at a time', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { server, call } = await start({ run: async (state) => { await gate; return passEveryTurn(state); } });
  try {
    const first = await (await call('', { method: 'POST', body: { bots: ['wally', 'winny'] } })).json();
    const second = await call('', { method: 'POST', body: { bots: ['wally', 'winny'] } });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).id, first.id);
  } finally {
    release();
    server.close();
  }
});

test('"You (as Winny)": the game waits for your pick, logs it, and saves no profile game', async () => {
  const fsMod = await import('fs');
  const os = await import('os');
  const pathMod = await import('path');
  const file = pathMod.join(os.tmpdir(), `winny-picks-${Date.now()}.jsonl`);
  process.env.FILM_PICKS_FILE = file;
  process.env.FILM_HUMAN = '1';
  // Wally passes; "me" gets asked once (swap one tile or swap two), then passes.
  let asked = false;
  const run = async (state) => {
    if (state.film.bots[state.currentPlayer] === 'me' && !asked) {
      asked = true;
      const rack = state.racks[state.currentPlayer];
      const swap = (n) => ({ move: { isExchange: true, word: '', position: '', score: 0, tiles: rack.slice(0, n).map((letter) => ({ letter })) }, staticRank: n, equity: 10 - n, leave: rack.slice(n).join(''), avgReply: 30 - n, bingoPct: 10 });
      return { state, ask: { candidates: [swap(1), swap(2)] } };
    }
    return passEveryTurn(state);
  };
  const { server, archive, call } = await start({ run });
  try {
    const { id } = await (await call('', { method: 'POST', body: { bots: ['wally', 'me'] } })).json();
    let body;
    for (let i = 0; i < 50 && !body?.waiting; i++) {
      body = await (await call(`/${id}`)).json();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(body.waiting.candidates.length, 2);
    assert.equal((await call(`/${id}/pick`, { method: 'POST', body: { index: 5 } })).status, 400);
    assert.equal((await call(`/${id}/pick`, { method: 'POST', body: { index: 1, reason: 'lane' } })).status, 200);
    const done = await untilDone(call, id);
    assert.equal(done.status, 'done');
    const swapped = done.events.find((e) => e.winny?.how === 'you');
    assert.equal(swapped.winny.pick, 1);
    assert.equal(swapped.entry.type, 'exchange');
    assert.equal((await call(`/${id}/reason`, { method: 'POST', body: { turn: swapped ? 2 : 0, reason: 'leave' } })).status, 200);

    const lines = fsMod.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.type), ['pick', 'game', 'reason']);
    assert.equal(lines[0].pickRank, 2);
    assert.equal(lines[0].reason, 'lane');
    assert.equal(lines[0].candidates.length, 2);
    assert.equal(lines[0].board.length, 15);
    assert.equal(await archive.getById(id), null);
  } finally {
    server.close();
    delete process.env.FILM_HUMAN;
    delete process.env.FILM_PICKS_FILE;
    fsMod.rmSync(file, { force: true });
  }
});

test('"You (as Winny)" is refused unless the server allows it', async () => {
  const { server, call } = await start();
  try {
    assert.equal((await call('', { method: 'POST', body: { bots: ['wally', 'me'] } })).status, 400);
    const bots = (await (await call('/bots')).json()).bots.map((b) => b.id);
    assert.ok(!bots.includes('me'));
  } finally {
    server.close();
  }
});
