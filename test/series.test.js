// Series (2026-12-17): a rematch keeps the finished game's settings and
// carries a series score on (games/series.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DAILY_SECRET = process.env.DAILY_SECRET || 'test-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('./fakePool.js');
const { createMemoryArchive } = await import('../games/archive.js');
const { nextSeries, seriesView } = await import('../games/series.js');

async function startServer() {
  const app = express();
  app.use('/games', createGamesRouter(createFakePool(), { archive: createMemoryArchive() }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/games`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  return { post, close: () => server.close() };
}

test('a rematch copies the finished game, and the series score carries on', async () => {
  const srv = await startServer();
  try {
    const first = await srv.post('', { mode: 'bs', opponentId: 'vera', minutes: 7, overtimeMinutes: 2, offRecord: true });
    assert.equal(first.status, 201);
    assert.equal(first.body.state.series, null);
    // Not over yet: no rematch.
    const early = await srv.post('', { rematchOf: first.body.gameId, token: first.body.token });
    assert.equal(early.status, 409);
    await srv.post(`/${first.body.gameId}/resign`, { token: first.body.token }); // a loss
    // The body's own settings are ignored for a rematch.
    const second = await srv.post('', { rematchOf: first.body.gameId, token: first.body.token, mode: 'classic', opponentId: 'wally', minutes: 25 });
    assert.equal(second.status, 201);
    const s = second.body.state;
    assert.deepEqual(s.series, { id: first.body.gameId, game: 2, you: 0, them: 1, draws: 0 });
    assert.equal(s.offRecord, true);
    assert.equal(s.clock.initialMs, 7 * 60000);
    const resigned = await srv.post(`/${second.body.gameId}/resign`, { token: second.body.token });
    assert.deepEqual(resigned.body.state.series, { id: first.body.gameId, game: 2, you: 0, them: 2, draws: 0 });
    const third = await srv.post('', { rematchOf: second.body.gameId, token: second.body.token });
    assert.equal(third.body.state.series.game, 3);
    assert.equal(third.body.state.series.id, first.body.gameId);
    // Someone else's game (no token, not signed in) can't be rematched.
    const stranger = await srv.post('', { rematchOf: second.body.gameId });
    assert.equal(stranger.status, 404);
  } finally {
    srv.close();
  }
});

test('series view is from each seat, draws counted apart', () => {
  const prev = { ended: true, final: { winner: 'draw' }, series: { id: 'g1', game: 2, score: { 1: 1, 2: 0, draws: 0 } } };
  const next = nextSeries('g2', prev);
  assert.deepEqual(next, { id: 'g1', game: 3, score: { 1: 1, 2: 0, draws: 1 } });
  const ended = { ended: true, final: { winner: 'bot' }, series: next };
  assert.deepEqual(seriesView(ended, 2), { id: 'g1', game: 3, you: 1, them: 1, draws: 1 });
});
