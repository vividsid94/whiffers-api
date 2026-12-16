// BS Wally's head (whiffers/BS_PLAN.md step 3): when to call BS, and when
// to bluff.
//
// Both come from one question: "what real plays fit THESE squares, from
// the tiles I can't see?" A face-down play shows its squares, so we list
// every real word that fits them (the main line's word, with every cross
// word it makes also real) and could be drawn from the unseen tiles, and
// score each one - with blanks in it too, if any blank is unseen.
//
//   - Calling: a claim no real play there can score is a certain lie.
//     Otherwise it's a bet: how likely the claim is if honest (how much of
//     the real plays' weight sits at exactly that score) against a bluff
//     spread over the plausible range, weighed by what each mistake costs
//     (letting a bluff through gives away the claim; a wrong call loses a
//     turn).
//   - Bluffing: inflate a real play to a higher score that a real play
//     there could make (from the other side's view, so it's believable),
//     or, when his real options are poor, slip a made-up word down.
//
// Plain JS over the word list rather than Go: a play's squares pin the
// word's length and some of its letters, so it's a filtered scan of one
// length's words - a few ms.

import { PREMIUM_GRID } from '../rules/staticData.js';
import { letterScores } from '../rules/scoreFunctions.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const isLetter = (cell) => typeof cell === 'string';
const other = (player) => (player === 1 ? 2 : 1);

// Wally's dials. The BS bluffers (BS_DIALS below) are other sets of these.
export const WALLY_BS = {
  // How often he thinks a human claim is a bluff before looking at it.
  suspicion: 0.25,
  // How bunched-up he thinks a bluffer's claims are (higher: more calls).
  bluffSpread: 5,
  // What losing a turn costs him, in points (a wrong call).
  turnValue: 28,
  // How often he bluffs when level; more when behind, less when ahead.
  bluffRate: 0.16,
  // Inflating: how far above the real score he'll go (at least minInflate).
  minInflate: 3,
  maxInflate: 24,
  // A made-up word only when his best real play scores under this.
  phonyBelow: 16,
};

function letterMult(code) { return code === 1 ? 2 : code === 2 ? 3 : 1; }
function wordMult(code) { return code === 3 ? 2 : code === 4 ? 3 : 1; }

// The run of board letters plus new squares along one line through
// `squares`, or null if the squares don't sit on one line.
function lineThrough(board, squares, dir) {
  const [dr, dc] = dir === 'h' ? [0, 1] : [1, 0];
  const fixedAxis = dir === 'h' ? 'row' : 'col';
  const along = dir === 'h' ? 'col' : 'row';
  if (!squares.every(s => s[fixedAxis] === squares[0][fixedAxis])) return null;
  const newSet = new Set(squares.map(s => `${s.row},${s.col}`));
  const occupied = (r, c) => r >= 0 && r < 15 && c >= 0 && c < 15 && (isLetter(board[r][c]) || newSet.has(`${r},${c}`));
  const sorted = [...squares].sort((a, b) => a[along] - b[along]);
  let r = sorted[0].row; let c = sorted[0].col;
  while (occupied(r - dr, c - dc)) { r -= dr; c -= dc; }
  const cells = [];
  while (occupied(r, c)) {
    cells.push({ row: r, col: c, isNew: newSet.has(`${r},${c}`), letter: isLetter(board[r][c]) ? board[r][c] : null });
    r += dr; c += dc;
  }
  // A gap between the new squares means it isn't one word.
  if (cells.filter(x => x.isNew).length !== squares.length) return null;
  return cells;
}

// What a letter on square `sq` adds through its cross word (the other
// direction): null if there's no cross word, else the fixed part and the
// multipliers, plus which letters make it a real word.
function crossFor(board, blankSet, sq, dir, isValidWord) {
  const [dr, dc] = dir === 'h' ? [1, 0] : [0, 1]; // perpendicular to the main line
  let r = sq.row - dr; let c = sq.col - dc;
  const before = [];
  while (r >= 0 && c >= 0 && isLetter(board[r][c])) { before.unshift({ r, c }); r -= dr; c -= dc; }
  r = sq.row + dr; c = sq.col + dc;
  const after = [];
  while (r < 15 && c < 15 && isLetter(board[r][c])) { after.push({ r, c }); r += dr; c += dc; }
  if (before.length === 0 && after.length === 0) return null;
  const value = (p) => (blankSet.has(`${p.r},${p.c}`) ? 0 : letterScores[board[p.r][p.c]]);
  const fixedSum = [...before, ...after].reduce((sum, p) => sum + value(p), 0);
  const pre = before.map(p => board[p.r][p.c]).join('');
  const post = after.map(p => board[p.r][p.c]).join('');
  const allowed = new Set([...ALPHABET].filter(L => isValidWord(pre + L + post)));
  const code = PREMIUM_GRID[sq.row][sq.col];
  return { fixedSum, allowed, lm: letterMult(code), wm: wordMult(code) };
}

// P(a random n-tile hand from a pool with `have` of a letter out of `total`
// holds at least `need` of it) - hypergeometric.
function atLeast(need, have, total, n) {
  if (need <= 0) return 1;
  if (need > have || need > n) return 0;
  const choose = (a, b) => {
    if (b < 0 || b > a) return 0;
    let v = 1;
    for (let i = 1; i <= b; i++) v = (v * (a - b + i)) / i;
    return v;
  };
  const all = choose(total, n);
  let p = 0;
  for (let k = need; k <= Math.min(have, n); k++) p += (choose(have, k) * choose(total - have, n - k)) / all;
  return p;
}

// Every score a real play on `squares` could make for the player who isn't
// `viewer`, drawing from the tiles `viewer` can't see (the other rack plus
// the bag). Returns { scores: Map(score -> weight), total }.
export function possiblePlays(state, viewer, squares, { isValidWord, wordsOfLength }) {
  const board = state.board;
  const blankSet = new Set(state.blankTiles.map(b => `${b.row},${b.col}`));
  const pool = [...state.racks[other(viewer)], ...state.bag];
  const counts = {};
  for (const t of pool) counts[t] = (counts[t] ?? 0) + 1;
  const blanks = counts['?'] ?? 0;
  const hand = Math.min(7, state.racks[other(viewer)].length || 7);

  // The main line: the direction the squares run in (a single square takes
  // whichever direction makes a word, horizontal first).
  let dir = null; let line = null;
  for (const d of ['h', 'v']) {
    const l = lineThrough(board, squares, d);
    if (l && l.length > 1) { dir = d; line = l; break; }
  }
  const scores = new Map();
  if (!line) return { scores, total: 0 };

  const newCells = line.filter(x => x.isNew);
  const crosses = newCells.map(sq => crossFor(board, blankSet, sq, dir, isValidWord));
  const pattern = line.map(x => x.letter);
  const bingo = squares.length === 7 ? 50 : 0;

  // The main word's fixed letters and multipliers.
  let mainFixed = 0; let mainWm = 1;
  line.forEach((x) => {
    if (!x.isNew) mainFixed += blankSet.has(`${x.row},${x.col}`) ? 0 : letterScores[x.letter];
    else mainWm *= wordMult(PREMIUM_GRID[x.row][x.col]);
  });
  const newIdx = line.map((x, i) => (x.isNew ? i : -1)).filter(i => i >= 0);

  let total = 0;
  for (const word of wordsOfLength(line.length)) {
    let fits = true;
    for (let i = 0; i < pattern.length; i++) {
      if (pattern[i] && pattern[i] !== word[i]) { fits = false; break; }
    }
    if (!fits) continue;
    const letters = newIdx.map(i => word[i]);
    if (!letters.every((L, k) => !crosses[k] || crosses[k].allowed.has(L))) continue;

    // Tiles needed vs. unseen: a shortfall has to come from blanks.
    const need = {};
    for (const L of letters) need[L] = (need[L] ?? 0) + 1;
    let short = 0;
    let weight = 1;
    for (const [L, n] of Object.entries(need)) {
      const have = counts[L] ?? 0;
      short += Math.max(0, n - have);
      weight *= atLeast(Math.min(n, have), have, pool.length, hand);
    }
    if (short > blanks) continue;
    if (short > 0) weight *= atLeast(short, blanks, pool.length, hand);

    // Score with each choice of which new tiles are blanks (none, one, two).
    const scoreWith = (blankAt) => {
      let main = mainFixed; let sum = 0;
      newCells.forEach((sq, k) => {
        const v = blankAt.has(k) ? 0 : letterScores[letters[k]];
        const lm = letterMult(PREMIUM_GRID[sq.row][sq.col]);
        main += v * lm;
        const x = crosses[k];
        if (x) sum += (x.fixedSum + v * x.lm) * x.wm;
      });
      return main * mainWm + sum + bingo;
    };
    const add = (score, w) => { scores.set(score, (scores.get(score) ?? 0) + w); total += w; };
    const usable = (blankAt) => {
      // Letters not on blanks must be in the pool.
      const left = { ...counts };
      return letters.every((L, k) => blankAt.has(k) || (left[L] = (left[L] ?? 0) - 1) >= 0);
    };
    if (short === 0) add(scoreWith(new Set()), weight);
    if (blanks >= 1) {
      for (let a = 0; a < letters.length; a++) {
        const b1 = new Set([a]);
        if (usable(b1)) add(scoreWith(b1), weight * 0.15);
        if (blanks >= 2) {
          for (let b = a + 1; b < letters.length; b++) {
            const b2 = new Set([a, b]);
            if (usable(b2)) add(scoreWith(b2), weight * 0.02);
          }
        }
      }
    }
  }
  return { scores, total };
}

// Does Wally (`decider`) call BS on the pending play?
export function decideOnClaim(state, decider, deps, dials = WALLY_BS, random = Math.random) {
  const pending = state.bs.pending;
  const { scores } = possiblePlays(state, decider, pending.tiles, deps);
  const claim = pending.claim;
  // Nothing real there scores that: a certain lie.
  if (!scores.has(claim)) return { decision: 'challenge', pBluff: 1 };
  // Honest: people put down their best play there, so it's how likely this
  // score is given nothing higher was on - its weight against the weight
  // at this score or above. Bluff: spread over the scores a bluffer might
  // plausibly claim.
  let atOrAbove = 0;
  for (const [v, w] of scores) if (v >= claim) atOrAbove += w;
  const values = [...scores.keys()];
  const spread = Math.max(10, Math.max(...values) - Math.min(...values) + 1);
  const honest = (1 - dials.suspicion) * (scores.get(claim) / atOrAbove);
  const bluff = dials.suspicion * (dials.bluffSpread / spread);
  const pBluff = bluff / (bluff + honest);
  // Calling right denies the claim; calling wrong loses a turn. A little
  // noise so he isn't a calculator.
  const nerve = 0.8 + random() * 0.45;
  const challenge = pBluff * claim * nerve > (1 - pBluff) * dials.turnValue;
  return { decision: challenge ? 'challenge' : 'accept', pBluff };
}

// The BS bluffers on the opponent picker (rules/opponents.js bsOnly), by
// id. Anyone else (Wally) plays with WALLY_BS.
export const BS_DIALS = {
  // Vera, the liar: bluffs about every other play, and big; rarely calls -
  // a liar assumes everyone else is honest.
  vera: { ...WALLY_BS, bluffRate: 0.4, minInflate: 10, maxInflate: 30, phonyBelow: 26, suspicion: 0.12, bluffSpread: 2 },
  // Bea, the believer: never bluffs, calls only sure lies.
  bea: { ...WALLY_BS, bluffRate: 0, suspicion: 0.01, bluffSpread: 1 },
  // Ace, the poker face: small believable bluffs (more when behind), and
  // calls more sharply than Wally.
  ace: { ...WALLY_BS, bluffRate: 0.22, minInflate: 3, maxInflate: 12, phonyBelow: 12, suspicion: 0.35, bluffSpread: 9 },
};

export function bsDials(opponentId) {
  return BS_DIALS[opponentId] ?? WALLY_BS;
}

// How much Wally wants to bluff this turn: more when behind.
export function bluffChance(state, player, dials = WALLY_BS) {
  const lead = state.scores[player] - state.scores[other(player)];
  const factor = lead < -60 ? 1.8 : lead < -25 ? 1.35 : lead > 60 ? 0.45 : lead > 25 ? 0.75 : 1;
  return Math.min(0.6, dials.bluffRate * factor);
}

// A believable inflated claim for a real play scoring `realScore` on
// `squares`: a higher score a real play there could make, as seen by the
// other side (so they can't rule it out). Null if there's none.
export function inflatedClaim(state, player, squares, realScore, deps, dials = WALLY_BS, random = Math.random) {
  const { scores } = possiblePlays(state, other(player), squares, deps);
  const options = [...scores.entries()].filter(([s]) => s >= realScore + dials.minInflate && s <= realScore + dials.maxInflate);
  if (options.length === 0) return null;
  // Lean towards the likelier (more believable) scores.
  const sum = options.reduce((a, [, w]) => a + Math.sqrt(w), 0);
  let pick = random() * sum;
  for (const [s, w] of options) {
    pick -= Math.sqrt(w);
    if (pick <= 0) return s;
  }
  return options[options.length - 1][0];
}

// A made-up word from a real candidate: swap one new tile for a pricier
// letter off the rack so it scores more. `rack` is the player's tiles;
// returns tile lists (each a phony) for the caller to score and check.
export function phonyVariants(move, rack) {
  const tiles = move.tiles;
  const out = [];
  tiles.forEach((t, i) => {
    if (t.isBlank) return;
    const used = {};
    for (const x of tiles) if (!x.isBlank) used[x.letter] = (used[x.letter] ?? 0) + 1;
    const spare = {};
    for (const L of rack) if (L !== '?') spare[L] = (spare[L] ?? 0) + 1;
    for (const [L, n] of Object.entries(used)) spare[L] -= n;
    for (const [L, n] of Object.entries(spare)) {
      if (n > 0 && letterScores[L] > letterScores[t.letter]) {
        out.push(tiles.map((x, j) => (j === i ? { ...x, letter: L } : x)));
      }
    }
  });
  return out;
}
