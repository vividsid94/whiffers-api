// node --test   (run from the repo root; no database or network needed)
// BS mode (games/bs.js, whiffers/BS_PLAN.md): every cell of the rules
// table, the turn skip, and that a face-down play's letters never reach the
// opponent's snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { origPool } from '../rules/staticData.js';
import { createState, applyPass, assertTileConservation, MoveError } from '../games/engine.js';
import {
  createBsState, applyBsPlay, resolveBs, assertNoPending, applyBotBsMove,
} from '../games/bs.js';
import { possiblePlays, decideOnClaim, inflatedClaim, phonyVariants } from '../games/bsBrain.js';
import { toClientSnapshot } from '../games/view.js';
import { isValidWord, wordsOfLength } from '../games/dictionary.js';

const nwl = (w) => isValidWord('NWL23', w);
const deps = { isValidWord: nwl, wordsOfLength: (n) => wordsOfLength('NWL23', n) };

function bagStartingWith(rack1, rack2) {
  const rest = origPool.split('');
  for (const t of [...rack1, ...rack2]) rest.splice(rest.indexOf(t), 1);
  return [...rack1, ...rack2, ...rest];
}

function newBsGame(rack1 = 'CATSDOG', rack2 = 'EEIRSTN', firstPlayer = 1) {
  const s = createState({
    mode: 'bs', lexicon: 'NWL23', opponentId: 'wally',
    bag: bagStartingWith(rack1.split(''), rack2.split('')), firstPlayer,
  });
  s.bs = createBsState();
  return s;
}

const across = (word, row, col) => word.split('').map((letter, i) => ({ row, col: col + i, letter, isBlank: false }));
const CAT = across('CAT', 7, 6); // real word, through the centre
const DCG = across('DCG', 7, 6); // made up

test('a face-down play: nothing on the board, nothing scored, the opponent decides', () => {
  const s = newBsGame();
  const next = applyBsPlay(s, 1, CAT, 10, nwl);
  assert.ok(next.board[7].every(c => typeof c !== 'string'), 'board untouched while face down');
  assert.equal(next.scores[1], 0);
  assert.equal(next.currentPlayer, 2);
  assert.equal(next.bs.pending.realScore, 10); // C3 A1 T1, double word
  assert.equal(next.bs.pending.bluff, false);
  assert.deepEqual(next.racks[1], s.racks[1], 'tiles stay on the rack until decided');
  assertTileConservation(next);
});

test('honest + accepted: scores the claim, tiles land, turn passes', () => {
  const s = resolveBs(applyBsPlay(newBsGame(), 1, CAT, 10, nwl), 2, 'accept');
  assert.equal(s.board[7][6], 'C');
  assert.equal(s.scores[1], 10);
  assert.equal(s.currentPlayer, 2);
  assert.equal(s.racks[1].length, 7, 'refilled');
  assert.equal(s.history.at(-1).bs.decision, 'accept');
  assert.equal(s.bs.pending, null);
  assert.equal(s.bs.last.caught, false);
  assertTileConservation(s);
});

test('honest + challenged: it stands and the challenger loses their next turn', () => {
  const s = resolveBs(applyBsPlay(newBsGame(), 1, CAT, 10, nwl), 2, 'challenge');
  assert.equal(s.board[7][6], 'C');
  assert.equal(s.scores[1], 10);
  assert.equal(s.currentPlayer, 1, 'player 1 goes again');
  assert.equal(s.scorelessRun, 0, 'the lost turn is not a scoreless turn');
  const [play, skipped] = s.history.slice(-2);
  assert.equal(play.bs.lostTurn, true);
  assert.equal(skipped.player, 2);
  assert.equal(skipped.bs.lostTurn, true);
  assert.equal(s.bs.last.lostTurn, true);
  assertTileConservation(s);
});

test('made-up word + accepted: it stands, phony and claimed score included', () => {
  const pending = applyBsPlay(newBsGame(), 1, DCG, 30, nwl);
  assert.equal(pending.bs.pending.bluff, true);
  assert.deepEqual(pending.bs.pending.invalidWords, ['DCG']);
  const s = resolveBs(pending, 2, 'accept');
  assert.equal(s.board[7][6], 'D');
  assert.equal(s.scores[1], 30, 'the claim, not the real score');
  assert.equal(s.history.at(-1).bs.bluff, true);
  assertTileConservation(s);
});

test('inflated claim + challenged: caught, tiles back, 0, a scoreless turn', () => {
  const before = newBsGame();
  const pending = applyBsPlay(before, 1, CAT, 25, nwl); // really 10
  assert.equal(pending.bs.pending.bluff, true);
  assert.deepEqual(pending.bs.pending.invalidWords, []);
  const s = resolveBs(pending, 2, 'challenge');
  assert.ok(s.board[7].every(c => typeof c !== 'string'), 'nothing landed');
  assert.deepEqual(s.racks[1], before.racks[1], 'same rack, nothing drawn');
  assert.equal(s.scores[1], 0);
  assert.equal(s.scorelessRun, 1);
  assert.equal(s.currentPlayer, 2, "challenger's turn");
  assert.equal(s.history.at(-1).bs.caught, true);
  assert.deepEqual(s.history.at(-1).bs.tiles.map(t => t.letter), ['C', 'A', 'T']);
  assertTileConservation(s);
});

test('claiming less than it is worth is not a bluff, and scores the claim', () => {
  const pending = applyBsPlay(newBsGame(), 1, CAT, 4, nwl);
  assert.equal(pending.bs.pending.bluff, false);
  const s = resolveBs(pending, 2, 'challenge');
  assert.equal(s.scores[1], 4);
  assert.equal(s.currentPlayer, 1, 'the challenger still loses the turn');
});

test('a later play through an accepted made-up word is a bluff if the new word is not real', () => {
  let s = resolveBs(applyBsPlay(newBsGame('CATSDOG', 'EEIRSTN'), 1, DCG, 30, nwl), 2, 'accept');
  // Player 2 hooks an S onto DCG: DCGS isn't a word either.
  s = applyBsPlay(s, 2, [{ row: 7, col: 9, letter: 'S', isBlank: false }], 5, nwl);
  assert.equal(s.bs.pending.bluff, true);
  assert.deepEqual(s.bs.pending.invalidWords, ['DCGS']);
});

test('nobody plays, exchanges or passes over a face-down play; nobody decides their own', () => {
  const pending = applyBsPlay(newBsGame(), 1, CAT, 10, nwl);
  assert.throws(() => assertNoPending(pending), MoveError);
  assert.throws(() => applyBsPlay(pending, 2, across('TIE', 8, 6), 5, nwl), MoveError);
  assert.throws(() => resolveBs(pending, 1, 'accept'), MoveError);
  assert.throws(() => resolveBs(pending, 2, 'maybe'), MoveError);
  assert.throws(() => resolveBs(newBsGame(), 1, 'accept'), MoveError);
});

test('claims are whole points in range', () => {
  const s = newBsGame();
  for (const bad of [-1, 2.5, '10', null, undefined, 5000]) {
    assert.throws(() => applyBsPlay(s, 1, CAT, bad, nwl), MoveError, String(bad));
  }
});

test('the usual placement rules still apply face down', () => {
  const s = newBsGame();
  assert.throws(() => applyBsPlay(s, 1, across('CAT', 0, 0), 10, nwl), MoveError, 'first play off the centre');
  assert.throws(() => applyBsPlay(s, 1, across('ZZZ', 7, 6), 10, nwl), MoveError, 'tiles not on the rack');
});

test("the opponent's snapshot shows where and the claim, never the letters", () => {
  const s = applyBsPlay(newBsGame(), 1, CAT, 25, nwl);
  // Seat 1 sees its own play whole.
  const mine = toClientSnapshot('g', 1, s, { seat: 1, now: 0 });
  assert.deepEqual(mine.bs.pending.tiles.map(t => t.letter), ['C', 'A', 'T']);
  assert.equal(mine.bs.pending.bluff, true);
  // Seat 2 (as a multiplayer opponent would see it) gets squares + claim only.
  const theirs = toClientSnapshot('g', 1, s, { seat: 2, now: 0 });
  assert.deepEqual(theirs.bs.pending, { player: 2, squares: CAT.map(({ row, col }) => ({ row, col })), claim: 25 });
  assert.ok(!JSON.stringify(theirs.bs).includes('"letter"'));
  assert.equal(theirs.history.length, 0);
});

test('Wally puts his move down face down and claims its real score', () => {
  let s = newBsGame('CATSDOG', 'EEIRSTN', 2);
  const move = { isExchange: false, tiles: across('TIE', 7, 6).map(t => ({ ...t, isNew: true })) };
  s = applyBotBsMove(s, move, nwl);
  assert.equal(s.bs.pending.player, 2);
  assert.equal(s.bs.pending.claim, s.bs.pending.realScore);
  assert.equal(s.bs.pending.bluff, false);
  assert.equal(s.currentPlayer, 1);
  // The human sees only squares.
  const view = toClientSnapshot('g', 1, s, { now: 0 });
  assert.equal(view.bs.pending.tiles, undefined);
  assert.equal(view.bs.pending.squares.length, 3);
  // You challenge his honest play: you lose your turn, so it's his again.
  s = resolveBs(s, 1, 'challenge');
  assert.equal(s.currentPlayer, 2);
  assertTileConservation(s);
});

// A board with CAT down at 7,6-8 (scored), the human to play.
function boardWithCat() {
  let s = applyBsPlay(newBsGame('CATSDOG', 'EEIRSTN', 1), 1, CAT, 10, nwl);
  s = resolveBs(s, 2, 'accept');
  return applyPass(s, 2);
}

test("Wally's list of real plays on some squares includes the real one, at its real score", () => {
  // Wally (seat 2) looks at the human's squares from his side.
  const s = newBsGame('CATSDOG', 'EEIRSTN', 1);
  const { scores } = possiblePlays(s, 2, CAT, deps);
  assert.ok(scores.has(10), 'CAT itself (10)');
  assert.ok([...scores.keys()].every(v => v >= 0 && v <= 60));
  // After CAT: an S hooked on as CATS, with a word down from it.
  const t = boardWithCat();
  const down = [{ row: 7, col: 9, letter: 'S', isBlank: false }, { row: 8, col: 9, letter: 'O', isBlank: false }];
  const play = applyBsPlay(t, 1, down, 1, nwl).bs.pending;
  assert.ok(possiblePlays(t, 2, down, deps).scores.has(play.realScore), 'SO + CATS');
});

test('Wally always calls a claim no real play there could score', () => {
  const s = applyBsPlay(newBsGame(), 1, CAT, 55, nwl); // 3 tiles on the opening row can't make 55
  assert.equal(decideOnClaim(s, 2, deps, undefined, () => 0.5).decision, 'challenge');
});

test('Wally lets an ordinary honest claim through', () => {
  const s = applyBsPlay(newBsGame(), 1, CAT, 10, nwl);
  assert.equal(decideOnClaim(s, 2, deps, undefined, () => 0.5).decision, 'accept');
});

test("Wally's inflated claims are scores a real play there could make", () => {
  const s = newBsGame('CATSDOG', 'EEIRSTN', 2);
  const tiles = across('TIE', 7, 6);
  const claim = inflatedClaim(s, 2, tiles, 6, deps, undefined, () => 0.3);
  assert.ok(claim > 6);
  // From the human's side, it's on the list.
  assert.ok(possiblePlays(s, 1, tiles, deps).scores.has(claim));
});

test('phony variants swap a tile for a pricier one from the rack', () => {
  const variants = phonyVariants({ tiles: across('TIE', 7, 6) }, 'EEIRSTZ'.split(''));
  assert.ok(variants.length > 0);
  assert.ok(variants.some(v => v.map(t => t.letter).join('') === 'ZIE'));
});

test('going out on an accepted bluff ends the game', () => {
  let s = newBsGame();
  s = { ...s, bag: [], racks: { ...s.racks, 1: ['C', 'A', 'T'] } };
  // Put the drawn-away tiles somewhere so conservation isn't the point here.
  s = resolveBs(applyBsPlay(s, 1, CAT, 40, nwl), 2, 'accept');
  assert.equal(s.ended, true);
  assert.equal(s.endReason, 'wentOut');
});

test('passing works as normal once nothing is face down', () => {
  const s = applyPass(newBsGame(), 1);
  assert.equal(s.currentPlayer, 2);
  assert.equal(s.scorelessRun, 1);
});

test("each bluffer has their own dials; Bea never bluffs", async () => {
  const { bsDials, bluffChance, WALLY_BS } = await import('../games/bsBrain.js');
  assert.equal(bsDials('wally'), WALLY_BS);
  assert.equal(bsDials('nobody'), WALLY_BS);
  const s = newBsGame();
  assert.equal(bluffChance(s, 2, bsDials('bea')), 0);
  assert.ok(bluffChance(s, 2, bsDials('vera')) > bluffChance(s, 2, WALLY_BS));
});
