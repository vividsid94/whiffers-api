// Coach games (games/coach.js), with a stand-in for Go's /coach-grade.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';

// What the stand-in answers next: a function of the request, or null = down.
let answer = null;
let asked = [];
let botMove = null; // null: the bot can't be reached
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
    if (req.url === '/generate-moves' && botMove) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ moves: [botMove] }));
    }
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
const { toVerdict } = await import('../games/coach.js');
const { LINES, stopLine, hintsFor, recapLine } = await import('../games/coachTalk.js');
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

const mulligan = (srv, g) => srv.post(`/${g.gameId}/mulligan`, { token: g.token });

test('he stops a mistake; a mulligan gives a hint, or you let it stand', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    assert.deepEqual(g.state.coach, { mulligans: 3, of: 3, stop: null, hint: null });
    // Nothing to spend one on yet.
    assert.equal((await mulligan(srv, g)).body.state.coach.mulligans, 3);
    asked = [];
    answer = graded(0.2);
    const first = await send(srv, g, 'pass', 0);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.coach, { stopped: true });
    let s = first.body.state;
    assert.equal(s.currentPlayer, 1);
    assert.equal(s.history.length, 0);
    assert.deepEqual(s.myRack, g.state.myRack);
    assert.deepEqual(s.coach.stop, { line: "Don't pass here.", move: {} });
    // The whole position went to the grader, with how much this bot forgives.
    assert.equal(asked[0].unseen.length + asked[0].rack.length, 100);
    assert.equal(asked[0].stopBelow, 0.05);
    // Something else while he's waiting on you: not yet.
    assert.equal((await send(srv, g, 'exchange', 1, { tiles: [s.myRack[0]] })).body.error, 'coach_waiting');

    s = (await mulligan(srv, g)).body.state;
    assert.equal(s.coach.mulligans, 2);
    assert.equal(s.coach.stop, null);
    assert.deepEqual(s.coach.hint, { line: "There's a bingo here." });
    // The answer got lost and it's asked again: still one spent.
    assert.equal((await mulligan(srv, g)).body.state.coach.mulligans, 2);

    // Another mistake, another mulligan: a sharper hint, lit up on the board.
    s = (await send(srv, g, 'exchange', s.version, { tiles: [s.myRack[0]] })).body.state;
    assert.ok(s.coach.stop);
    s = (await mulligan(srv, g)).body.state;
    assert.equal(s.coach.mulligans, 1);
    assert.deepEqual(s.coach.hint.lane, { down: false, index: 7 });
    assert.ok(!JSON.stringify(s).includes('RETINAS'), 'the better move is not given away');

    // One you took back, played again: you've decided. It stands unasked.
    const n = asked.length;
    const last = await send(srv, g, 'pass', s.version);
    assert.equal(last.body.human.type, 'pass');
    assert.equal(asked.length, n);
    assert.equal(last.body.state.coach.hint, null);
    assert.equal(last.body.afterHuman.history[0].coach, undefined, 'nothing about it until the end');
    assert.ok(!JSON.stringify(last.body).includes('RETINAS'));

    const end = (await srv.post(`/${g.gameId}/resign`, { token: g.token })).body.state;
    const { coach } = end.history[0];
    assert.equal(coach.mistake, true);
    assert.equal(coach.best.word, 'RETINAS');
    assert.equal(coach.end, 'RETINAS was a bingo for 70.');
    assert.equal(coach.tries.length, 2);
    assert.equal(end.coach.recap, 'Remember RETINAS.');
  } finally { srv.close(); }
});

test('let it stand: the same move again, not checked twice', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    asked = [];
    answer = graded(0.2);
    await send(srv, g, 'pass', 0);
    const again = await send(srv, g, 'pass', 1);
    assert.equal(again.body.human.type, 'pass');
    assert.equal(asked.length, 1);
    assert.equal(again.body.afterHuman.coach.mulligans, 3);
    assert.equal(again.body.afterHuman.coach.stop, null);
  } finally { srv.close(); }
});

test('out of mulligans: the move lands at once, and is checked for the recap', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    const row = srv.pool.rows?.get?.(g.gameId) ?? [...(srv.pool.games?.values?.() ?? [])].find((x) => x.id === g.gameId);
    row.state.coach.mulligans = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    answer = async () => { await gate; return graded(0.2)(); };
    const r = await send(srv, g, 'pass', 0);
    assert.equal(r.body.human.type, 'pass');
    assert.equal(r.body.state.coach.mulligans, 0);
    // The game ends while it's still being checked: waited for.
    const over = srv.post(`/${g.gameId}/resign`, { token: g.token });
    setTimeout(release, 100);
    const end = (await over).body.state;
    assert.equal(end.history[0].coach.best.word, 'RETINAS');
  } finally { srv.close(); }
});

test('how strict he is depends on the bot', async () => {
  const srv = await startServer();
  try {
    answer = graded(0.1);
    const easy = await myGame(srv, { opponentId: 'beginner' });
    assert.equal((await send(srv, easy, 'pass', 0)).body.human.type, 'pass');
    await srv.post(`/${easy.gameId}/resign`, { token: easy.token });
    const hard = await myGame(srv, { opponentId: 'winny' });
    assert.equal((await send(srv, hard, 'pass', 0)).body.coach.stopped, true);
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
    assert.equal(r.body.coach?.stopped, true);
    assert.ok(r.body.state.clock.running);
    assert.ok(r.body.state.clock.player1Ms > 0, `left ${r.body.state.clock.player1Ms}`);
  } finally { srv.close(); }
});

test('no verdict: the move stands. The same move sent twice lands once', async () => {
  const srv = await startServer();
  try {
    const g = await myGame(srv);
    answer = null;
    const r = await send(srv, g, 'pass', 0);
    assert.equal(r.body.human.type, 'pass');
    assert.equal(r.body.afterHuman.coach.stop, null);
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
    assert.equal(g.state.coach.mulligans, 3);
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
    // Out of Coach on CSW: Whiffers+ wouldn't help, so it isn't offered.
    const csw = await srv.post('', { mode: 'classic', coach: true, lexicon: 'CSW24' }, 'free');
    assert.deepEqual([csw.status, csw.body.upgrade], [429, false]);
    assert.doesNotMatch(csw.body.reason, /Whiffers\+/);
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

test('what counts as a mistake', () => {
  const side = (win, equity) => ({ move: move('RETINAS'), win, equity, staticRank: 1 });
  const mistake = (over, bot = 'wally') => toVerdict({ ...graded(0)(), ...over }, bot).mistake;
  assert.equal(mistake({ lost: 0.05 }), false);
  assert.equal(mistake({ lost: 0.06 }), true);
  assert.equal(mistake({ lost: 0.06 }, 'beginner'), false);
  assert.equal(mistake({ lost: 0.06, early: true }), false);
  // Within 3 points of the best: never.
  assert.equal(mistake({ lost: 0.09, best: side(0.6, 30), played: side(0.51, 28) }), false);
  // Far behind: win chance barely moves, so points decide it.
  const behind = (win, spreadLost) => ({ lost: 0.014, spreadLost, best: side(win, 40), topStatic: side(win, 40), played: side(win - 0.014, 10) });
  assert.equal(mistake(behind(0.027, 30)), true);
  assert.equal(mistake(behind(0.027, 30), 'beginner'), false);
  assert.equal(mistake(behind(0.03, 8)), false);
  assert.equal(mistake(behind(0.5, 30)), false);
  // Endgames: only when the result changes.
  assert.equal(mistake({ endgame: true, lost: 1, pointsLost: 6 }), true);
  assert.equal(mistake({ endgame: true, lost: 0, pointsLost: 40 }), false);
});

const SAID = {
  'OUWSEAY': ["tile","You didn't need the S.","Hang on to the S.","Keep E, O, S and U.","YAW keeps the S and scores 5 more."],
  'ETAXRDE': ["keep","You broke up a good rack.","Two tiles is plenty.","Keep A, D, E, R and T.","EX keeps A, D, E, R and T. You'd bingo next turn 57% of the time, not 11%."],
  'IDMENFN': ["reply","That opens the right side for them.","Keep the right side closed.","Look down this column.","FIRMED gave them about 15 more points on the right side."],
  'NCAONII': ["bingo","There's a lot more in this rack.","There's a bingo here.","Look for -TION.","INACTION was a bingo for 64."],
  'RHRIUIS': ["trade","You're keeping two Rs.","Would you trade here?","Keep H, I, R and S.","Trade RIU and keep H, I, R and S."],
  '?SMVKDT': ["tile","That blank only got you 15 more points.","Save the blank.","Keep D, K, S, T and the blank.","VIM keeps the blank for 15 fewer points."],
  'SXECANR': ["tile","That S only got you 3 more points.","Hang on to the S.","Keep C, E, N, R and S.","AX keeps the S for 3 fewer points."],
  'TUOTELE': ["score","There's a lot more on this board.","There's a longer word.","Look down this column.","TOUZLE scores 26 more."],
};
// Eight real mistakes from bot games, as the move generator reported them.
// These follow LINES in coachTalk.js: change a line there, change it here.
test('what he says about real mistakes', async () => {
  const { readFile } = await import('node:fs/promises');
  const positions = JSON.parse(await readFile(new URL('./coachPositions.json', import.meta.url), 'utf8'));
  const said = Object.fromEntries(positions.map((p) => {
    const v = toVerdict({ endgame: false, early: false, topStatic: p.best, ...p }, 'wally');
    const turn = 0;
    return [p.rack, [v.reason.kind, stopLine({ ...v, turn }), ...hintsFor({ ...v, turn }).slice(0, 2).map((h) => h.line), v.end]];
  }));
  assert.deepEqual(said, SAID);
});

test('every hint list ends on the board or the rack, and never names the word', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const p of JSON.parse(await readFile(new URL('./coachPositions.json', import.meta.url), 'utf8'))) {
    const v = toVerdict({ endgame: false, early: false, topStatic: p.best, ...p }, 'wally');
    const hints = hintsFor({ ...v, turn: 1 });
    assert.ok(hints.at(-1).tile || hints.at(-1).trade, p.rack);
    for (const h of [...hints, { line: stopLine({ ...v, turn: 1 }) }]) {
      assert.ok(h.line && !/[{}]|undefined|null/.test(h.line), h.line);
      assert.ok(!v.best.word || !h.line.includes(v.best.word), h.line);
    }
  }
});

test('his word on the game', () => {
  const m = (kind, word, lost, fixed = false) => ({ kind, best: { type: 'play', word }, lost, fixed });
  assert.equal(recapLine([], 0), LINES.recap.clean[0]);
  assert.equal(recapLine([m('keep', 'AX', 8), m('bingo', 'RETINAS', 20)], 0), 'Remember RETINAS.');
  assert.equal(recapLine([m('keep', 'AX', 8), m('keep', 'EX', 6), m('score', 'JO', 9)], 0), LINES.recap.often.keep);
  assert.equal(recapLine([m('keep', 'AX', 8, true)], 0), LINES.recap.allFixed[0]);
});
