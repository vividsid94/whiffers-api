import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanData, mergeData } from '../auth/userData.js';

test('cleanData keeps only known fields and types', () => {
  const out = cleanData({
    settings: { theme: 'purple', soundMuted: 'yes', extra: 1 },
    streak: { win: -3 },
    hwr: { best: 12.7, exhibits: { a: { at: 'nonsense', seen: 1 }, b: 'x' } },
    junk: { big: true },
  });
  assert.deepEqual(Object.keys(out).sort(), ['hwr', 'settings', 'streak', 'v']);
  assert.deepEqual(out.settings, {});
  assert.equal(out.streak.win, 0);
  assert.equal(out.hwr.best, 12);
  assert.deepEqual(Object.keys(out.hwr.exhibits), ['a']);
  assert.equal(out.hwr.exhibits.a.seen, false);
});

test('mergeData: settings and streak take the newest; Heads Will Roll never loses anything', () => {
  const stored = {
    settings: { theme: 'dark', soundMuted: true },
    streak: { win: 5 },
    hwr: { best: 20, exhibits: { q1: { at: '2026-11-01T00:00:00.000Z', seen: true }, q2: { at: '2026-11-02T00:00:00.000Z', seen: false } } },
  };
  const incoming = {
    settings: { theme: 'light' },
    streak: { win: 0 },
    hwr: { best: 14, exhibits: { q2: { at: '2026-11-05T00:00:00.000Z', seen: true }, q3: { at: '2026-11-06T00:00:00.000Z', seen: false } } },
  };
  const out = mergeData(stored, incoming);
  assert.deepEqual(out.settings, { theme: 'light', soundMuted: true });
  assert.equal(out.streak.win, 0);
  assert.equal(out.hwr.best, 20);
  assert.deepEqual(Object.keys(out.hwr.exhibits).sort(), ['q1', 'q2', 'q3']);
  assert.deepEqual(out.hwr.exhibits.q2, { at: '2026-11-02T00:00:00.000Z', seen: true });
});

test('mergeData with nothing stored is just the cleaned input', () => {
  assert.deepEqual(mergeData(null, { streak: { win: 2 } }), { v: 1, streak: { win: 2 } });
});

test('settings.look keeps only free or earned choices', async () => {
  const { LOOK_CHOICES } = await import('../auth/looks.js');
  const out = cleanData({ settings: { look: { tile: 'ivory', board: 'nope', premium: 'contrast', letters: 'classic', points: false, motion: 'x', coords: false, rackOrder: 'random', extra: 1 } } });
  assert.deepEqual(out.settings.look, { tile: 'ivory', board: 'whiffers', premium: 'contrast', letters: 'classic', points: false, motion: true, coords: false, rackOrder: 'alpha', avatar: 'initial', title: null, frame: 'none', crown: false, shimmer: false, ticket: 'plain', effect: 'none', celebration: 'none', finish: 'none', ambience: 'none', sound: 'none', rack: 'none', banner: 'none', constellation: false });
  // An earned choice needs its unlock, in the stored or the sent blob.
  LOOK_CHOICES.tile.gold = 'six-hundred';
  try {
    assert.equal(mergeData({}, { settings: { look: { tile: 'gold' } } }).settings.look.tile, 'caramel');
    const merged = mergeData({ unlocks: { 'six-hundred': { at: '2026-01-01T00:00:00.000Z', seen: true } } }, { settings: { look: { tile: 'gold' } } });
    assert.equal(merged.settings.look.tile, 'gold');
  } finally {
    delete LOOK_CHOICES.tile.gold;
  }
});

test('avatar and title need their unlocks; others see only those', async () => {
  const { identityFrom, cleanLook: cleanLookFor } = await import('../auth/looks.js');
  const at = '2026-01-01T00:00:00.000Z';
  const look = { avatar: 'clown', title: 'wally-slayer' };
  assert.deepEqual(mergeData({}, { settings: { look } }).settings.look.avatar, 'initial');
  assert.equal(mergeData({}, { settings: { look } }).settings.look.title, null);
  const earned = mergeData({ unlocks: { clowned: { at, seen: true }, 'wally-slayer': { at, seen: true } } }, { settings: { look } });
  assert.deepEqual(identityFrom(earned), { avatar: 'clown', title: 'wally-slayer', frame: 'none', crown: false, shimmer: false, banner: 'none' });
  assert.deepEqual(identityFrom({}), { avatar: 'initial', title: null, frame: 'none', crown: false, shimmer: false, banner: 'none' });
  // Banner: only an earned board you own (free boards don't count).
  assert.equal(cleanLookFor({ banner: 'wood' }, { 'daily-regular': { at, seen: true } }).banner, 'wood');
  assert.equal(cleanLookFor({ banner: 'wood' }, {}).banner, 'none');
  assert.equal(cleanLookFor({ banner: 'plain' }, {}).banner, 'none');
});

test('frames, crown, shimmer and tickets need their unlocks', async () => {
  const { identityFrom, cleanLook } = await import('../auth/looks.js');
  const { UNLOCK_CATEGORY_IDS, ALL_UNLOCK_IDS } = await import('../auth/unlockCatalog.js');
  const has = (ids) => Object.fromEntries(ids.map((id) => [id, { at: '2026-01-01T00:00:00.000Z', seen: true }]));
  const want = { frame: 'gold', crown: true, shimmer: true, ticket: 'gold' };
  assert.deepEqual([cleanLook(want, {}).frame, cleanLook(want, {}).crown, cleanLook(want, {}).shimmer, cleanLook(want, {}).ticket], ['none', false, false, 'plain']);
  assert.equal(cleanLook({ frame: 'bronze' }, has(ALL_UNLOCK_IDS.slice(0, 10))).frame, 'bronze');
  assert.equal(cleanLook({ frame: 'silver' }, has(ALL_UNLOCK_IDS.slice(0, 10))).frame, 'none');
  const bots = has(UNLOCK_CATEGORY_IDS.bots);
  assert.equal(cleanLook({ frame: 'rainbow', crown: true }, bots).frame, 'rainbow');
  assert.equal(cleanLook({ crown: true }, bots).crown, true);
  assert.equal(cleanLook({ crown: true, shimmer: true }, has(UNLOCK_CATEGORY_IDS.arcade)).crown, false);
  assert.deepEqual(identityFrom({ unlocks: has(ALL_UNLOCK_IDS), settings: { look: want } }), { avatar: 'initial', title: null, frame: 'gold', crown: true, shimmer: true, banner: 'none' });
});
