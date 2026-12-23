// Coach games (games/coach.js), with a stand-in for Go's /coach-grade.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';

// What the stand-in answers next: a function of the request, or null = down.
let answer = null;
let asked = [];
const go = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    if (req.url === '/coach-grade') {
      asked.push(JSON.parse(body));
      const out = answer && await answer(asked.at(-1));
      res.writeHead(out ? 200 : 503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out ?? {}));
    }
    if (req.url === '/generate-moves' && JSON.parse(body).topN === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ moves: [move('RETINAS', { score: 70 })] }));
    }
    // The bot's move: never answered here.
    res.writeHead(503); res.end('{}');
  });
});
await new Promise((r) => go.listen(0, '127.0.0.1', r));
process.env.GO_SERVICE_URL = `http://127.0.0.1:${go.address().port}`;
process.env.DAILY_SECRET ||= 'test-secret-0123456789abcdef';

const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMemoryArchive, lineForSeat } = await import('../games/archive.js');
const { createMemoryUsage } = await import('../engine/usage.js');
const { finishTimedOutGames } = await import('../games/abandoned.js');
const { unlocksFromLines } = await import('../auth/unlocks.js');
const { toGrade, shouldTakeBack, hintsFor } = await import('../games/coach.js');
test.after(() => go.close());

const USERS = {
  free: { id: 'u-free', name: 'Free', username: 'free' },
  plus: { id: 'u-plus', name: 'Plus', username: 'plus', plan: 'plus', planUntil: null },
};
const fakeAuth = {
  api: { getSession: async ({ headers }) => { const u = USERS[headers.get('x-test-user')]; return u ? { user: u } : null; } },
  $context: Promise.resolve({ adapter: { findOne: async () => null } }),
};

async function startServer() {
  const pool = createFakePool();
  const archive = createMemoryArchive();
  const app = express();
  app.use('/games', createGamesRouter(pool, { auth: fakeAuth, archive, usage: createMemoryUsage() }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = async (path, body, user = 'plus') => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(user ? { 'X-Test-User': user } : {}) }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  const mine = async (user) => (await fetch(`${base}/mine`, { headers: { 'X-Test-User': user } })).json();
  return { pool, archive, post, mine, close: () => server.close() };
}

// A Coach game where you move first.
async function myGame(srv, extra = {}) {
  for (;;) {
    const g = await srv.post('', { mode: 'classic', opponentId: 'wally', coach: true, ...extra });
    assert.equal(g.status, 201);
    if (g.body.state.currentPlayer === 1) return g.body;
    await srv.post(`/${g.body.gameId}/resign`, { token: g.body.token });
  }
}
const send = (srv, g, kind, version, body = {}) => srv.post(`/${g.gameId}/${kind}`, { token: g.token, clientMoveId: crypto.randomUUID(), expectedVersion: version, deferBot: true, ...body });

const move = (letters, { row = 7, col = 7, down = false, score = 20, leave = '' } = {}) => ({
  word: letters, score, leave, totalValue: score,
  tiles: [...letters].map((letter, i) => ({ row: down ? row + i : row, col: down ? col : col + i, letter, isNew: true, isBlank: false })),
});
const graded = (lost, { best = move('RETINAS', { score: 70 }), equity = 70 } = {}) => () => ({
  endgame: false, lost, lostErr: 0.003, pointsLost: 0,
  best: { move: best, win: 0.6, equity, staticRank: 1 },
  played: { move: { word: 'Pass', score: 0 }, win: 0.6 - lost, equity: 0, staticRank: 0 },
  topStatic: { move: best, win: 0.6, equity, staticRank: 1 },
});

test('a weak move comes back once, with hints; the second one stands', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    assert.deepEqual((await srv.post(`/${g.gameId}/hint`, { token: g.token })).body.hints,
      ["There's a bingo in this rack.", 'Look along row 8.', 'It starts at 8H, with an R.']);
    asked = [];
    answer = graded(0.2);
    const first = await send(srv, g, 'pass', 0);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.coach, { retry: true });
    const s = first.body.state;
    assert.equal(s.currentPlayer, 1);
    assert.equal(s.history.length, 0);
    assert.deepEqual(s.myRack, g.state.myRack);
    assert.equal(s.coach.retry.hints.length, 3);
    assert.deepEqual((await srv.post(`/${g.gameId}/hint`, { token: g.token })).body.hints, s.coach.retry.hints);
    assert.ok(!JSON.stringify(s.coach).includes('RETINAS'), 'the best move is not given away');
    // The whole position went to the grader: 86 unseen + 7 on your rack... of 100.
    assert.equal(asked[0].unseen.length + asked[0].rack.length, 100);

    // The same move again: already graded, and it stands.
    const second = await send(srv, g, 'pass', 1);
    assert.equal(second.body.human.type, 'pass');
    assert.equal(asked.length, 1);
    const entry = second.body.afterHuman.history[0];
    assert.equal(entry.coach.grade, 'large');
    assert.equal(entry.coach.lost, 20);
    assert.equal(entry.coach.secondTry, true);
    assert.equal(entry.coach.best.word, 'RETINAS');
    assert.equal(second.body.afterHuman.coach.retry, null);
  } finally { srv.close(); }
});

test('how strict he is depends on the bot, and a different second move is graded afresh', async () => {
  const srv = await startServer();
  try {
    answer = graded(0.1);
    const easy = await myGame(srv, { opponentId: 'beginner' });
    assert.equal((await send(srv, easy, 'pass', 0)).body.human.type, 'pass');
    await srv.post(`/${easy.gameId}/resign`, { token: easy.token });
    const hard = await myGame(srv, { opponentId: 'winny' });
    assert.equal((await send(srv, hard, 'pass', 0)).body.coach.retry, true);
    const r = await send(srv, hard, 'exchange', 1, { tiles: [hard.state.myRack[0]] });
    assert.equal(r.body.human.type, 'exchange');
    assert.equal(r.body.afterHuman.history[0].coach.grade, 'medium');
  } finally { srv.close(); }
});

test('your clock stops while he thinks, and the game cannot run out meanwhile', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv, { minutes: 1, overtimeMinutes: 0 });
    // 0.3 s left on your clock.
    const row = srv.pool.rows?.get?.(g.gameId) ?? [...(srv.pool.games?.values?.() ?? [])].find((x) => x.id === g.gameId);
    row.state.clock = { ...row.state.clock, remaining: { 1: 300, 2: 60000 }, turnStartedAt: Date.now() };
    let swept = null;
    answer = async () => {
      await new Promise((r) => setTimeout(r, 700));
      swept = await finishTimedOutGames(srv.pool, srv.archive);
      return graded(0.2)();
    };
    const r = await send(srv, g, 'pass', 0);
    assert.equal(r.status, 200);
    assert.equal(swept, 0);
    assert.equal(r.body.coach?.retry, true);
    assert.ok(r.body.state.clock.running);
    assert.ok(r.body.state.clock.player1Ms > 0, `left ${r.body.state.clock.player1Ms}`);
  } finally { srv.close(); }
});

test('no grade: the move stands. The same move sent twice lands once', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    answer = null;
    const r = await send(srv, g, 'pass', 0);
    assert.equal(r.body.human.type, 'pass');
    assert.equal(r.body.afterHuman.history[0].coach, undefined);
    await srv.post(`/${g.gameId}/resign`, { token: g.token });

    const h = await myGame(srv);
    asked = [];
    answer = async () => { await new Promise((res) => setTimeout(res, 150)); return graded(0)(); };
    const body = { token: h.token, clientMoveId: crypto.randomUUID(), expectedVersion: 0, deferBot: true };
    const both = await Promise.all([srv.post(`/${h.gameId}/pass`, body), srv.post(`/${h.gameId}/pass`, body)]);
    assert.deepEqual(both.map((x) => x.status), [200, 200]);
    assert.equal(asked.length, 1);
    assert.equal(both[1].body.state.history.length, 1);
  } finally { srv.close(); }
});

test('one free game a day, Classic only, signed in; a rematch goes on without him', async () => {
  const srv = await startServer();
  try {
    assert.equal((await srv.post('', { mode: 'classic', coach: true }, null)).status, 401);
    assert.equal((await srv.post('', { mode: 'inch', coach: true })).status, 400);
    const g = (await srv.post('', { mode: 'classic', coach: true }, 'free')).body;
    assert.deepEqual(g.state.coach, { retry: null });
    assert.equal((await srv.mine('free')).coachToday, 1);
    const again = await srv.post('', { mode: 'classic', coach: true }, 'free');
    assert.equal(again.status, 429);
    assert.deepEqual([again.body.error, again.body.gate, again.body.upgrade], ['daily_limit', 'coach', true]);
    await srv.post(`/${g.gameId}/resign`, { token: g.token }, 'free');
    const re = await srv.post('', { rematchOf: g.gameId, token: g.token }, 'free');
    assert.equal(re.status, 201);
    assert.equal(re.body.state.coach, undefined);
    // Whiffers+: only the free allowance on CSW, whatever you played on NWL.
    assert.equal((await srv.post('', { mode: 'classic', coach: true })).status, 201);
    assert.equal((await srv.mine('plus')).plus, true);
    assert.equal((await srv.post('', { mode: 'classic', coach: true, lexicon: 'CSW24' })).status, 201);
    assert.equal((await srv.post('', { mode: 'classic', coach: true, lexicon: 'CSW24' })).status, 429);
    assert.equal((await srv.post('', { mode: 'classic', coach: true })).status, 201);
  } finally { srv.close(); }
});

test('saved as coached: in stats, not cheese, and no help-free unlock', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    await srv.post(`/${g.gameId}/resign`, { token: g.token });
    await new Promise((r) => setTimeout(r, 20));
    const rec = await srv.archive.getById(g.gameId);
    const line = lineForSeat(rec, 1);
    assert.equal(line.coached, true);
    assert.equal(line.you.cheese, false);
    assert.equal(line.offRecord, false);
    const win = { ...line, result: 'win', you: { score: 400 }, them: { score: 300 } };
    assert.ok(!unlocksFromLines([win])['wally-slayer']);
    assert.ok(unlocksFromLines([{ ...win, coached: false }])['wally-slayer']);
  } finally { srv.close(); }
});

test('grades', () => {
  const grade = (over, words) => toGrade({ ...graded(0)(), ...over }, words).grade;
  assert.equal(grade({ lost: 0.02 }), 'best');
  assert.equal(grade({ lost: 0.04 }), 'small');
  assert.equal(grade({ lost: 0.1 }), 'medium');
  assert.equal(grade({ lost: 0.11 }), 'large');
  const side = (win, equity) => ({ move: move('RETINAS'), win, equity, staticRank: 1 });
  // Best, but it scores well under the top play.
  assert.equal(grade({ best: side(0.6, 30), played: side(0.6, 30), topStatic: side(0.58, 38) }), 'wow');
  // A lost game: nothing wins more, so nothing's mind-blowing.
  assert.equal(grade({ best: side(0, 10), played: side(0, 10), topStatic: side(0, 18) }), 'best');
  assert.equal(grade({ best: side(0.6, 30), played: side(0.6, 30), topStatic: side(0.6, 30) }, ['QUIXOTRYS']), 'wow');
  assert.equal(grade({ best: side(0.6, 30), played: side(0.6, 30), topStatic: side(0.6, 30) }, ['QUA']), 'best');
  // Already won: the win chance can't move, a missed bingo still counts.
  assert.equal(grade({ lost: 0.004, best: side(0.99, 70), topStatic: side(0.99, 70), played: side(0.986, 20) }), 'medium');
  // Far behind: win chance barely moves, so points decide it.
  const behind = (win, spreadLost, lost = 0.014) => ({ lost, spreadLost, best: side(win, 40), topStatic: side(win, 40), played: side(win - lost, 10) });
  assert.equal(grade(behind(0.027, 30)), 'large');
  assert.equal(grade(behind(0.047, 30, 0.023)), 'large');
  assert.equal(grade(behind(0.03, 8)), 'small');
  assert.equal(grade(behind(0.03, 3)), 'best');
  assert.equal(grade(behind(0.5, 30)), 'best');
  const re = toGrade({ ...graded(0)(), ...behind(0.027, 30) });
  assert.equal(re.points, 30);
  assert.equal(shouldTakeBack(re, 'wally'), true);
  assert.equal(shouldTakeBack(re, 'beginner'), false);
  // Endgames: a changed result is large; otherwise by points.
  assert.equal(grade({ endgame: true, lost: 1, pointsLost: 6 }), 'large');
  assert.equal(grade({ endgame: true, lost: 0, pointsLost: 8 }), 'small');
  assert.equal(shouldTakeBack({ isBest: false, lost: 9, equityLost: 2 }, 'wally'), false);
  assert.equal(shouldTakeBack({ isBest: false, lost: 9, equityLost: 12 }, 'wally'), true);
});

test('hints', () => {
  const best = (m, extra = {}) => ({ type: 'play', word: m.word, score: m.score, isBingo: false, tiles: m.tiles, ...extra });
  assert.deepEqual(hintsFor(best(move('ANTRORSE', { row: 14, col: 0, score: 77 }), { isBingo: true }), { tiles: [], score: 21 }),
    ["There's a bingo in this rack.", 'Look along the bottom row.', 'It starts at 15A, with an A.']);
  assert.deepEqual(hintsFor(best(move('QUA', { col: 3, down: true, score: 30 })), { tiles: move('AQU').tiles, score: 14 }),
    ['Right tiles, wrong place.', 'Look down column D.', 'It starts at D8, with a Q.']);
  assert.equal(hintsFor(best(move('RETINAS', { score: 90 }), { isBingo: true }), { tiles: move('NASTIER').tiles, score: 66 })[0], "There's a better bingo.");
  // The leave is only blamed when it's what cost you.
  const first = (score, leaveLost) => hintsFor(best(move('QUA', { score: 24 })), { tiles: move('DOG').tiles, score }, leaveLost)[0];
  assert.equal(first(20, 9), 'Think about what you keep.');
  assert.equal(first(20, 1), 'The best play uses 3 tiles.');
  assert.equal(first(20, -6), 'The best play uses 3 tiles.');
  assert.equal(first(12, 5), "There's more than 12 here.");
  assert.deepEqual(hintsFor({ type: 'exchange', keep: '?S' }, null), ['Is any of this worth playing?', 'Trade some tiles in.', 'Keep the blank, S.']);
});
