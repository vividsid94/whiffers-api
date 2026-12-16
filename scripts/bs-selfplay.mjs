// BS self-play (whiffers/BS_PLAN.md step 3): Wally against Wally, to tune
// games/bsBrain.js's dials. Needs a move generator - run Go locally rather
// than spend Railway time:
//   GO_SERVICE_URL=http://localhost:8099 node scripts/bs-selfplay.mjs [games=20]
// 2026-12-16: a well-chosen inflated claim looks like a real play, so his
// speculative calls hit inflated and honest plays about equally (10-game
// runs: spread 12 -> ~10% of each). Set to bluffSpread 5: he catches
// certain lies and most made-up words, and rarely throws a turn away.
//
// Prints how often he bluffs, how often each kind of bluff gets through,
// and how often his calls are right - the aim is that calling him is
// neither free nor hopeless.
import { createState, assertTileConservation } from '../games/engine.js';
import { createBsState, runBsBotTurn } from '../games/bs.js';
import { WALLY_BS } from '../games/bsBrain.js';
import { isValidWord, wordsOfLength } from '../games/dictionary.js';
import { origPool } from '../rules/staticData.js';

const games = Number(process.argv[2] ?? 20);
// Try a dial without editing the brain, e.g. BS_DIALS='{"bluffSpread":18}'.
const dials = { ...WALLY_BS, ...JSON.parse(process.env.BS_DIALS ?? '{}') };
const deps = {
  isValidWord: (w) => isValidWord('NWL23', w),
  wordsOfLength: (n) => wordsOfLength('NWL23', n),
};

function shuffled() {
  const bag = origPool.split('');
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag;
}

const t = {
  plays: 0, honest: 0, inflated: 0, phony: 0,
  honestCalled: 0, inflatedCalled: 0, phonyCalled: 0,
  inflateBy: 0, scores: [], turns: 0, ms: 0,
};

for (let g = 0; g < games; g++) {
  let state = createState({ mode: 'bs', lexicon: 'NWL23', opponentId: 'wally', bag: shuffled(), firstPlayer: 1 + (g % 2) });
  state.bs = createBsState();
  let guard = 0;
  while (!state.ended && guard++ < 200) {
    const started = performance.now();
    state = await runBsBotTurn(state, deps, Math.random, { player: state.currentPlayer, dials });
    t.ms += performance.now() - started;
    t.turns += 1;
  }
  assertTileConservation(state);
  for (const h of state.history) {
    const r = h.bs;
    if (!r || r.lostTurn && !('claim' in r)) continue;
    t.plays += 1;
    const kind = r.invalidWords.length > 0 ? 'phony' : r.claim > r.realScore ? 'inflated' : 'honest';
    t[kind] += 1;
    if (r.decision === 'challenge') t[`${kind}Called`] += 1;
    if (kind === 'inflated') t.inflateBy += r.claim - r.realScore;
  }
  t.scores.push(...Object.values(state.scores));
  process.stdout.write(`game ${g + 1}: ${state.scores[1]}-${state.scores[2]} (${state.endReason})\n`);
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
const bluffs = t.inflated + t.phony;
console.log(`
${games} games, ${t.plays} face-down plays, avg score ${Math.round(t.scores.reduce((a, b) => a + b, 0) / t.scores.length)}
bluffs: ${pct(bluffs, t.plays)} of plays (${t.inflated} inflated, avg +${(t.inflateBy / Math.max(1, t.inflated)).toFixed(1)}; ${t.phony} made-up words)
called: honest ${pct(t.honestCalled, t.honest)} (wrong calls), inflated ${pct(t.inflatedCalled, t.inflated)}, made-up ${pct(t.phonyCalled, t.phony)}
right calls: ${pct(t.inflatedCalled + t.phonyCalled, t.inflatedCalled + t.phonyCalled + t.honestCalled)} of all calls
avg turn ${Math.round(t.ms / t.turns)} ms (Go included)`);
