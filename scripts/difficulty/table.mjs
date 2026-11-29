// Puzzle difficulty, step 3 (whiffers/PUZZLE_DIFFICULTY_PLAN.md): turns the
// graded positions into a small lookup table, and checks it honestly.
// Runs entirely on your computer.
//
//   node scripts/difficulty/table.mjs [positionsFile]
//
// Reads .local/difficulty/positions.jsonl (from the Go step). Prints:
//   1. how often players missed, by each single detail and rating band -
//      to see which details actually matter;
//   2. the honesty check: build the table on 80% of games, then on the other
//      20% compare its predictions with "every puzzle is average". If the
//      table doesn't predict misses better, it isn't worth shipping.
// Writes .local/difficulty/puzzle_difficulty_table.json for the Go service.

import fs from 'fs';
import { fileURLToPath } from 'url';

const DIR = fileURLToPath(new URL('../../.local/difficulty/', import.meta.url));
const file = process.argv[2] || DIR + 'positions.jsonl';

// "Found it": lost at most this much equity against the best move.
const FOUND_LOSS = Number(process.env.FOUND_LOSS ?? 0.01);
// A table cell needs this many positions, or it falls back to a coarser one.
const MIN_CELL = 150;
// Tags are judged for club players, and split into even thirds of the
// puzzles they'd see - so the tags actually vary from puzzle to puzzle.
const TARGET_BAND = '1500-1799';

const band = (r) => (r == null ? null : r < 1200 ? '<1200' : r < 1500 ? '1200-1499' : r < 1800 ? '1500-1799' : '1800+');
const BANDS = ['<1200', '1200-1499', '1500-1799', '1800+'];

// Each detail: a name and how to bucket a position. Kept coarse on purpose.
const DETAILS = {
  kind: (p) => (p.exchange ? 'exchange' : p.bingo ? 'bingo' : 'play'),
  len: (p) => (p.exchange ? '-' : p.wordLen <= 4 ? '<=4' : p.wordLen <= 6 ? '5-6' : p.wordLen === 7 ? '7' : p.wordLen === 8 ? '8' : '9+'),
  prob: (p) => (!p.bingo ? '-' : !p.probRank ? 'unranked' : p.probRank <= 2000 ? '<=2k' : p.probRank <= 8000 ? '2k-8k' : p.probRank <= 16000 ? '8k-16k' : '16k+'),
  rivals: (p) => (p.closeRivals === 0 ? '0' : p.closeRivals <= 2 ? '1-2' : p.closeRivals <= 5 ? '3-5' : '6+'),
  gap: (p) => (p.gap2 < 3 ? '<3' : p.gap2 < 10 ? '3-10' : p.gap2 < 25 ? '10-25' : '25+'),
  scoreRank: (p) => (p.exchange ? '-' : p.scoreRank === 1 ? '1' : p.scoreRank <= 3 ? '2-3' : '4+'),
  newTiles: (p) => (p.exchange ? '-' : p.newTiles <= 2 ? '1-2' : p.newTiles <= 4 ? '3-4' : p.newTiles <= 6 ? '5-6' : '7'),
  lexicon: (p) => (p.lex === 'CSW24' ? 'CSW' : 'NWL/TWL'),
};

// Table key, finest first; each later entry is the fallback when a cell is thin.
const KEYS = [
  ['kind', 'len', 'prob', 'rivals', 'gap'],
  ['kind', 'len', 'prob', 'gap'],
  ['kind', 'len', 'rivals', 'gap'],
  ['kind', 'len', 'rivals'],
  ['kind', 'rivals'],
  ['kind'],
];

const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  .filter((p) => band(p.r))
  .map((p) => ({ ...p, band: band(p.r), missed: p.loss > FOUND_LOSS ? 1 : 0 }));

const pct = (x) => `${Math.round(100 * x)}%`.padStart(4);
console.log(`${rows.length} rated positions (found = within ${FOUND_LOSS} equity of the best move)\n`);

// --- 1. Each detail on its own, miss rate per rating band ------------------
function rate(list) { return list.length ? list.reduce((s, p) => s + p.missed, 0) / list.length : NaN; }
console.log(`${'overall'.padEnd(22)} ${BANDS.map((b) => b.padStart(10)).join('')}`);
console.log(`${''.padEnd(22)} ${BANDS.map((b) => pct(rate(rows.filter((p) => p.band === b))).padStart(10)).join('')}\n`);
for (const [name, fn] of Object.entries(DETAILS)) {
  const groups = new Map();
  for (const p of rows) {
    const k = fn(p);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  console.log(name);
  for (const [k, list] of [...groups].sort()) {
    const cells = BANDS.map((b) => {
      const inBand = list.filter((p) => p.band === b);
      return (inBand.length < 50 ? '   .' : pct(rate(inBand))).padStart(10);
    }).join('');
    console.log(`  ${k.padEnd(12)} ${String(list.length).padStart(7)} ${cells}`);
  }
}

// --- 2. Build on 80%, check on 20% -----------------------------------------
const isTest = (p) => p.g % 5 === 0; // whole games stay on one side
const train = rows.filter((p) => !isTest(p));
const test = rows.filter(isTest);
const keyOf = (p, fields) => fields.map((f) => DETAILS[f](p)).join('|');

function build(data) {
  const levels = KEYS.map((fields) => {
    const cells = {};
    for (const p of data) {
      const k = `${p.band}#${keyOf(p, fields)}`;
      (cells[k] ??= [0, 0]);
      cells[k][0]++;
      cells[k][1] += p.missed;
    }
    return { fields, cells };
  });
  const bandRate = Object.fromEntries(BANDS.map((b) => [b, rate(data.filter((p) => p.band === b))]));
  return { levels, bandRate };
}
function predict(model, p) {
  for (const { fields, cells } of model.levels) {
    const c = cells[`${p.band}#${keyOf(p, fields)}`];
    if (c && c[0] >= MIN_CELL) return c[1] / c[0];
  }
  return model.bandRate[p.band];
}
// Cut-offs splitting the target band's puzzles into even thirds by predicted
// miss rate.
function thirds(model, data) {
  const preds = data.filter((p) => p.band === TARGET_BAND).map((p) => predict(model, p)).sort((a, b) => a - b);
  return { easyBelow: preds[Math.floor(preds.length / 3)], hardFrom: preds[Math.floor((2 * preds.length) / 3)] };
}

const model = build(train);
const cuts = thirds(model, train);
const tagOf = (x) => (x < cuts.easyBelow ? 'Easy' : x < cuts.hardFrom ? 'Medium' : 'Hard');
let brierTable = 0;
let brierBase = 0;
const byTag = {};
for (const p of test) {
  const pred = predict(model, p);
  brierTable += (pred - p.missed) ** 2;
  brierBase += (model.bandRate[p.band] - p.missed) ** 2;
  const t = `${p.band} ${tagOf(pred)}`;
  (byTag[t] ??= [0, 0]);
  byTag[t][0]++;
  byTag[t][1] += p.missed;
}
brierTable /= test.length;
brierBase /= test.length;
const gain = 1 - brierTable / brierBase;
console.log(`\nHonesty check on ${test.length} held-back positions (lower error is better):`);
console.log(`  "every puzzle average" error ${brierBase.toFixed(4)}`);
console.log(`  table error                  ${brierTable.toFixed(4)}  (${(100 * gain).toFixed(1)}% better)`);
console.log('  real miss rate of held-back puzzles, by the tag the table gave them:');
for (const b of BANDS) {
  const parts = ['Easy', 'Medium', 'Hard'].map((t) => {
    const c = byTag[`${b} ${t}`];
    return c ? `${t} ${pct(c[1] / c[0])} (${c[0]})` : `${t}    -`;
  });
  console.log(`    ${b.padEnd(10)} ${parts.join('   ')}`);
}

// --- Write the table, built from all the data ------------------------------
// Only the target band, and only cells big enough to be used. A cell's key
// is "<level>#<details>", level being its index in `keys` (finest first);
// the Go service tries each level in order and falls back to bandRate.
const full = build(rows);
const fullCuts = thirds(full, rows);
const cells = {};
full.levels.forEach(({ cells: levelCells }, level) => {
  for (const [k, c] of Object.entries(levelCells)) {
    const [b, details] = k.split('#');
    if (b === TARGET_BAND && c[0] >= MIN_CELL) cells[`${level}#${details}`] = Math.round((1000 * c[1]) / c[0]) / 1000;
  }
});
const out = {
  about: 'Puzzle difficulty (whiffers/PUZZLE_DIFFICULTY_PLAN.md), built by whiffers-api scripts/difficulty/table.mjs from cross-tables annotated games. Miss rates of club players (rated ' + TARGET_BAND + ').',
  band: TARGET_BAND, foundLoss: FOUND_LOSS, positions: rows.length,
  easyBelow: Math.round(1000 * fullCuts.easyBelow) / 1000,
  hardFrom: Math.round(1000 * fullCuts.hardFrom) / 1000,
  keys: KEYS, bandRate: Math.round(1000 * full.bandRate[TARGET_BAND]) / 1000,
  cells, heldOutGain: Math.round(1000 * gain) / 1000,
};
fs.writeFileSync(DIR + 'puzzle_difficulty_table.json', JSON.stringify(out, null, 1) + '\n');
console.log(`\nThirds for club players: Easy below ${pct(out.easyBelow)} predicted misses, Hard from ${pct(out.hardFrom)}`);
console.log(`${Object.keys(cells).length} table cells -> ${DIR}puzzle_difficulty_table.json`);
