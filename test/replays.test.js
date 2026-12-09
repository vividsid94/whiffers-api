// Replays (games/replays.js): any finished game by id, for the Viewer -
// saved games, guests' bot games and friend games - and never a game
// that's still going.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

const { findReplay, REPLAY_ID } = await import('../games/replays.js');
const { createState, applyPass, applyResign } = await import('../games/engine.js');

const BAG = 'AAAAAAAAABBCCDDDDEEEEEEEEEEEEFFGGGHHIIIIIIIIIJKLLLLMMNNNNNNOOOOOOOOPPQRRRRRRSSSSTTTTTTUUUUVVWWXYYZ??'.split('');

function endedState() {
  let s = createState({ mode: 'play', lexicon: 'NWL2023', opponentId: 'wally', bag: BAG, firstPlayer: 1 });
  s = applyPass(s, 1);
  return applyResign(s, 2);
}
const nothing = { getArchived: async () => null, getBotGame: async () => null, getMpGame: async () => null };

test('replays: only UUIDs are looked up', async () => {
  assert.equal(REPLAY_ID.test(crypto.randomUUID()), true);
  assert.equal(await findReplay('36909', { ...nothing, getArchived: async () => { throw new Error('looked up'); } }), null);
});

test('replays: a saved game comes back with both names and every move', async () => {
  const id = crypto.randomUUID();
  const record = { id, source: 'bot', mode: 'play', lexicon: 'NWL2023', seats: { 1: { userId: 'u1', name: 'sid' }, 2: { userId: null, name: 'Wally', botId: 'wally' } }, state: endedState() };
  const replay = await findReplay(id, { ...nothing, getArchived: async (x) => (x === id ? record : null) });
  assert.equal(replay.player1Name, 'sid');
  assert.equal(replay.player2Name, 'Wally');
  assert.equal(replay.opponentIsBot, true);
  assert.equal(replay.state.ended, true);
  assert.equal(replay.state.history.length, 2);
});

test('replays: a guest\'s ended bot game is found; one still going is not', async () => {
  const id = crypto.randomUUID();
  const row = { id, status: 'ended', user_id: null, user_name: null, state: endedState() };
  const replay = await findReplay(id, { ...nothing, getBotGame: async () => row });
  assert.equal(replay.player1Name, 'Guest');
  assert.equal(replay.player2Name, 'Wally');
  const going = { ...row, status: 'active', state: createState({ mode: 'play', lexicon: 'NWL2023', opponentId: 'wally', bag: BAG, firstPlayer: 1 }) };
  assert.equal(await findReplay(id, { ...nothing, getBotGame: async () => going }), null);
});

test('replays: an ended friend game shows guests as Guest', async () => {
  const id = crypto.randomUUID();
  const game = { id, status: 'ended', settings: { mode: 'classic', lexicon: 'NWL2023' }, seats: { 1: { userId: 'u1', name: 'sid' }, 2: { guest: true, name: 'my real name' } }, state: { ...endedState(), multiplayer: true } };
  const replay = await findReplay(id, { ...nothing, getMpGame: async () => game });
  assert.equal(replay.player1Name, 'sid');
  assert.equal(replay.player2Name, 'Guest');
  assert.equal(replay.opponentIsBot, false);
});
