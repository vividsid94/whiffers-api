// Daily Starter (mini/): the small-board rules, and whole games over HTTP on
// a real Postgres (PGlite), with a stand-in for the Go move generator.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

// The stand-in's next answers. bot: a move, null (he passes) or 'down'.
let bot = null;
let topMoves = [];
let asked = [];
const go = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    asked.push({ url: req.url, body: JSON.parse(body) });
    const down = req.url === '/mini-bot-turn' ? bot === 'down' : topMoves === 'down';
    res.writeHead(down ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/mini-bot-turn' ? { move: bot } : { moves: topMoves }));
  });
});
await new Promise((r) => go.listen(0, '127.0.0.1', r));
process.env.GO_SERVICE_URL = `http://127.0.0.1:${go.address().port}`;

const { readPlay } = await import('../mini/rules.js');
const { dealFor, startBoard, PREMIUM_MAP, TILES } = await import('../mini/deal.js');
const { newGame, play, pass, swap, resign, assertAllTiles } = await import('../mini/game.js');
const { createMiniRouter } = await import('../mini/routes.js');
const { ensureMiniSchema, cleanupMini } = await import('../mini/repo.js');

const DAY = '2026-12-28';
const db = new PGlite();
await ensureMiniSchema(db);
await ensureMiniSchema(db); // every boot runs it
const auth = { api: { getSession: async ({ headers }) => { const id = headers.get('x-test-user'); return id ? { user: { id } } : null; } } };
const app = express();
app.use('/mini', createMiniRouter(db, { auth, today: () => '2026-12-29' }));
const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
test.after(async () => { server.close(); go.close(); await db.close(); });
test.beforeEach(() => { bot = null; topMoves = []; asked = []; });

async function post(path, body = {}, user = null) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/mini${path}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain', ...(user ? { 'X-Test-User': user } : {}) }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
async function start(user = null, extra = {}) {
  const { status, body } = await post('', { date: DAY, ...extra }, user);
  assert.equal(status, 201);
  let { state } = body;
  return {
    id: state.gameId, token: body.token, first: body,
    send: async (kind, more = {}, meta = {}) => {
      const r = await post(`/${state.gameId}/${kind}`, { token: body.token, clientMoveId: crypto.randomUUID(), expectedVersion: state.version, ...more, ...meta });
      if (r.body.state) state = r.body.state;
      return r;
    },
  };
}
const tile = (row, col, letter, isBlank = false) => ({ row, col, letter, isBlank });
// Real plays for Dec 28: your OAK (and ABIDES) for 32, then his SIX for 50.
const OAK = [tile(2, 1, 'O'), tile(2, 2, 'A')];
const SIX = [tile(0, 5, 'S'), tile(1, 5, 'I'), tile(2, 5, 'X')];
const goMove = (tiles) => ({ tiles: tiles.map((t) => ({ ...t, isNew: true })) });

test('scores match the Go engine on plays from many boards', () => {
  const plays = JSON.parse(fs.readFileSync(new URL('./miniPlays.json', import.meta.url), 'utf8'));
  assert.ok(plays.length > 100);
  for (const p of plays) {
    const board = p.board.map((r) => [...r].map((c) => (c === '.' ? '' : c)));
    const tiles = p.tiles.map(([row, col, l]) => tile(row, col, l.toUpperCase(), l !== l.toUpperCase()));
    assert.equal(readPlay(board, PREMIUM_MAP, tiles).score, p.score, JSON.stringify(p));
  }
});

test('tiles that break the rules are refused', () => {
  const board = startBoard(dealFor(DAY, DAY));
  const error = (...tiles) => readPlay(board, PREMIUM_MAP, tiles).error;
  assert.match(error(tile(0, 0, 'N')), /taken/);
  assert.match(error(tile(1, 4, 'N'), tile(1, 4, 'O')), /taken/);
  assert.match(error(tile(1, 4, 'N'), tile(2, 5, 'O')), /straight/);
  assert.match(error(tile(10, 0, 'N'), tile(10, 2, 'O')), /Gaps/);
  assert.match(error(tile(10, 0, 'N'), tile(10, 1, 'O')), /connect/);
  assert.match(error(tile(11, 0, 'N')), /off the board/);
});

test('every day adds up, and days not started yet stay closed', () => {
  const { days } = JSON.parse(fs.readFileSync(new URL('../mini/boards.json', import.meta.url), 'utf8'));
  for (const d of days) assertAllTiles(newGame(d));
  assert.equal(dealFor('2026-12-30', '2026-12-29'), null);
  assert.equal(dealFor('nonsense', '2026-12-29'), null);
  assert.ok(dealFor(DAY, '2026-12-29'));
});

test('going out ends the game and scores the other rack', () => {
  const s = { ...newGame(dealFor(DAY, DAY)), bag: [], racks: { 1: ['A', 'O'], 2: ['X', 'Z'] } };
  const out = play(s, 1, OAK);
  assert.equal(out.endReason, 'wentOut');
  assert.equal(out.final.you, out.scores[1] + 2 * 18);
  assert.equal(out.final.won, true);
});

test('two turns each without a play end it; giving up is a loss even when ahead', () => {
  let s = newGame(dealFor(DAY, DAY));
  s = pass(pass(swap(s, ['N', 'A']), 2), 1);
  assertAllTiles(s);
  assert.equal(s.ended, false);
  s = pass(s, 2);
  assert.equal(s.endReason, 'scoreless');
  const gone = resign(newGame(dealFor(DAY, DAY)));
  assert.ok(gone.final.margin > 0);
  assert.equal(gone.final.won, false);
});

test('two people get the same game, and nothing they should not see', async () => {
  const a = await start();
  const b = await start();
  assert.notEqual(a.id, b.id);
  const { gameId: _a, ...one } = a.first.state;
  const { gameId: _b, ...two } = b.first.state;
  assert.deepEqual(one, two);
  const deal = dealFor(DAY, DAY);
  assert.equal(one.scores.you - one.scores.bot, 30);
  assert.equal(one.botRack, undefined);
  assert.equal(one.bagCount, deal.bag.length);
  assert.deepEqual(one.unseen, [...one.unseen].sort((x, y) => x.localeCompare(y)));
  assert.ok(!JSON.stringify(a.first).includes(deal.bag));
  // Same play, same tiles drawn.
  const [ra, rb] = [await a.send('play', { tiles: OAK }), await b.send('play', { tiles: OAK })];
  assert.equal(ra.status, 200);
  assert.deepEqual(ra.body.state.rack, rb.body.state.rack);
});

test('your play and his reply come back together, and he is asked with the day\'s seed', async () => {
  const g = await start();
  bot = goMove(SIX);
  const { body, status } = await g.send('play', { tiles: OAK });
  assert.equal(status, 200);
  const ask = asked.find((x) => x.url === '/mini-bot-turn').body;
  assert.equal(ask.seed, `starter:${DAY}:0`);
  assert.equal(ask.share, 0.45);
  assert.equal(ask.board[2][1], 'O');
  assert.deepEqual(body.state.history.map((h) => h.player), [1, 2]);
  assert.deepEqual(body.state.history.map((h) => [h.word, h.score]), [['OAK', 32], ['SIX', 50]]);
  assert.equal(body.state.history[1].rack, undefined);
  assert.equal(body.state.yourTurn, true);
  await g.send('pass');
  assert.equal(asked.at(-1).body.seed, `starter:${DAY}:1`);
});

test('a wrong word, a tile you do not have and an old tab are refused, and change nothing', async () => {
  const g = await start();
  const wrong = await g.send('play', { tiles: [tile(2, 1, 'C'), tile(2, 2, 'N')] });
  assert.equal(wrong.status, 422);
  assert.deepEqual(wrong.body.invalidWords, ['CNK', 'NBIDES']);
  assert.equal((await g.send('play', { tiles: [tile(2, 2, 'Z')] })).status, 422);
  assert.equal((await g.send('play', { tiles: [tile(1, 11, 'N')] })).status, 400);
  assert.equal((await g.send('pass', {}, { expectedVersion: 9 })).status, 409);
  assert.equal((await post(`/${g.id}/load`, { token: g.token })).body.state.version, 0);
  assert.equal((await post(`/${g.id}/load`, { token: 'x'.repeat(43) })).status, 404);
});

test('the same move sent twice is played once', async () => {
  const g = await start();
  const meta = { clientMoveId: crypto.randomUUID(), expectedVersion: 0 };
  const both = await Promise.all([g.send('play', { tiles: OAK }, meta), g.send('play', { tiles: OAK }, meta)]);
  const third = await g.send('play', { tiles: OAK }, meta);
  for (const r of [...both, third]) {
    assert.equal(r.status, 200);
    assert.equal(r.body.state.history.filter((h) => h.player === 1).length, 1);
  }
});

test('if he cannot be reached your play is kept, and he answers later', async () => {
  const g = await start();
  bot = 'down';
  const r = await g.send('play', { tiles: OAK });
  assert.equal(r.status, 200);
  assert.equal(r.body.state.botPending, true);
  assert.equal((await g.send('pass')).status, 409);
  assert.equal((await g.send('bot-turn')).status, 503);
  bot = null;
  const back = await g.send('bot-turn');
  assert.equal(back.body.state.yourTurn, true);
  assert.equal(back.body.state.history.at(-1).type, 'pass');
});

test('at the end you see his rack and the top word for each turn', async () => {
  const g = await start();
  topMoves = [{ score: 5, tiles: [{ ...tile(1, 4, 'O'), isNew: true }] }, { score: 21, tiles: [...OAK.map((t) => ({ ...t, isNew: true })), { row: 2, col: 3, letter: 'K' }] }];
  await g.send('pass');
  topMoves = 'down';
  const end = await g.send('pass');
  assert.equal(end.body.state.ended, true);
  assert.equal(end.body.state.botRack.length, 7);
  assert.equal(end.body.state.recap, null);
  // Worked out when it's next opened.
  topMoves = [{ score: 21, tiles: [...OAK.map((t) => ({ ...t, isNew: true })), { row: 2, col: 3, letter: 'K' }] }];
  const { body } = await post(`/${g.id}/load`, { token: g.token });
  assert.deepEqual(body.state.recap.map((w) => [w.word, w.score, w.tiles.length]), [['OAK', 21, 2], ['OAK', 21, 2]]);
  assert.equal((await g.send('pass')).status, 410);
});

test('signed in: you carry on with your game, and only the first finished one counts', async () => {
  const g = await start('ann');
  assert.equal((await g.send('play', { tiles: OAK })).status, 200);
  const again = await post('', { date: DAY }, 'ann');
  assert.equal(again.status, 200);
  assert.equal(again.body.state.gameId, g.id);
  assert.equal((await post(`/${g.id}/load`, {}, 'ann')).status, 200);
  assert.equal((await post(`/${g.id}/load`, {}, 'bob')).status, 404);

  // Two going at once; the one finished first counts.
  const second = await start('ann', { fresh: true });
  assert.equal((await second.send('resign')).body.state.counts, true);
  assert.equal((await g.send('resign')).body.state.counts, false);
  assert.equal((await (await start('bob')).send('resign')).body.state.counts, true);
  // Coming back to a day you've finished shows that game, not a new one.
  const back = await post('', { date: DAY }, 'ann');
  assert.equal(back.status, 200);
  assert.equal(back.body.state.gameId, second.id);
  assert.equal((await (await start()).send('resign')).body.state.counts, null);

  // Finished at the same moment: still just one.
  const pair = [await start('cat'), await start('cat', { fresh: true })];
  const done = await Promise.all(pair.map((p) => p.send('resign')));
  assert.deepEqual(done.map((r) => r.body.state.counts).sort(), [false, true]);
});

test('a day with no board, or not started, says so; old games are cleared but not ones that count', async () => {
  assert.deepEqual(await post('', { date: '2026-12-30' }), { status: 404, body: { error: 'no_board' } });
  assert.equal((await post('', {})).status, 404);
  await db.query("UPDATE mini_games SET updated_at = now() - interval '60 days'");
  await cleanupMini(db);
  const { rows } = await db.query('SELECT counts FROM mini_games');
  assert.ok(rows.length >= 3 && rows.every((r) => r.counts === true));
});
