// Puzzle difficulty, step 2a (whiffers/PUZZLE_DIFFICULTY_PLAN.md): turns the
// exported games into one line per gradeable turn, for the Go step to rank.
// Runs entirely on your computer - no database, no network.
//
//   node scripts/difficulty/turns.mjs [gamesFile] [outFile]
//
// Reads .local/difficulty/games.jsonl + players.jsonl (from export.mjs) and
// allanno.csv (which player id is #player1 / #player2). Writes
// .local/difficulty/turns.jsonl, one turn per line:
//   { g, p, r, lex, b, rack, pool, t, s, e }
//   g     annotated game id
//   p, r  player id and rating (rating for the game's lexicon family), or null
//   lex   lexicon name the Go service knows (resolveAnalysisLexicon)
//   b     the board before the turn: 225 chars, row by row; '.' empty,
//         uppercase letter, lowercase = blank
//   rack  the player's rack
//   pool  unseen tile count from their side (bag + opponent's rack)
//   t     'p' play or 'x' exchange
//   s     what they actually did: placed tiles "row,col,LETTER|..." (sorted),
//         or the exchanged letters sorted
//   e     true when the board was empty (a first play's mirror twin also counts)
//
// Same turn rules as index.js's computeGameEquity: skips challenge reversals
// and end-of-game bonuses, challenged-off plays, passes, and short racks that
// aren't a real endgame (an opponent's rack rebuilt only from what they
// played); stops a game at 14 or fewer unseen tiles. Unlike the equity batch
// it grades BOTH players' turns - a short rack already rules out the ones
// the annotator couldn't see.

import fs from 'fs';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { parse } from 'csv-parse/sync';
import {
  parseGCGToMoveHistory, findPlacedTiles, placedTilesSignature, computeRetroactivePool,
  resolveAnalysisLexicon, NON_DECISION_WORDS, exchangeLetterSignature, isBoardEmpty,
} from '../../annotated/gcg.js';

const DIR = fileURLToPath(new URL('../../.local/difficulty/', import.meta.url));
const gamesFile = process.argv[2] || DIR + 'games.jsonl';
const outFile = process.argv[3] || DIR + 'turns.jsonl';
const playersFile = DIR + 'players.jsonl';
const ALLANNO = fileURLToPath(new URL('../../allanno.csv', import.meta.url));

// annotated id -> [player1 id, player2 id]
const sides = new Map();
for (const row of parse(fs.readFileSync(ALLANNO), { columns: true, skip_empty_lines: true, trim: true, escape: '\\', relax_quotes: true })) {
  sides.set(Number(row.ID), [Number(row.player1ID) || null, Number(row.player2ID) || null]);
}

const ratings = new Map();
if (fs.existsSync(playersFile)) {
  for (const line of fs.readFileSync(playersFile, 'utf8').split('\n')) {
    if (!line) continue;
    const p = JSON.parse(line);
    ratings.set(p.id, p);
  }
}
function ratingFor(playerId, lexicon) {
  const p = ratings.get(playerId);
  if (!p) return null;
  const r = lexicon === 'CSW24' ? p.csw : p.twl;
  return Number(r) || Number(p.curr) || null;
}

function encodeBoard(board, blanks) {
  let s = '';
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      const cell = board[r][c];
      if (typeof cell !== 'string') { s += '.'; continue; }
      s += blanks.has(`${r},${c}`) ? cell.toLowerCase() : cell;
    }
  }
  return s;
}

const RACK_OK = /^[A-Z?]{1,7}$/;
const LETTERS_OK = /^[A-Z?]{1,7}$/;

const counts = { games: 0, noGcg: 0, turns: 0, skipped: 0 };
const out = fs.createWriteStream(outFile);
const rl = readline.createInterface({ input: fs.createReadStream(gamesFile), crlfDelay: Infinity });

for await (const line of rl) {
  if (!line) continue;
  const game = JSON.parse(line);
  counts.games++;
  let parsed;
  try {
    parsed = parseGCGToMoveHistory(game.gcg);
  } catch {
    counts.noGcg++;
    continue;
  }
  const { moveHistory, blankTiles, player1Username, player2Username, lexicon: gcgLexicon } = parsed;
  if (!moveHistory.length) { counts.noGcg++; continue; }
  const { lexicon } = resolveAnalysisLexicon(gcgLexicon || game.lexicon);
  const [p1, p2] = sides.get(game.id) ?? [null, null];

  for (let i = 0; i < moveHistory.length; i++) {
    const entry = moveHistory[i];
    if (NON_DECISION_WORDS.has(entry.word)) continue;
    const side = entry.player === player1Username ? 1 : entry.player === player2Username ? 2 : 0;
    const blanksBefore = blankTiles.filter((b) => typeof entry.beforeBoard[b.row]?.[b.col] === 'string');
    const rack = (entry.rack || '').toUpperCase();
    const unseen = computeRetroactivePool(entry.beforeBoard, blanksBefore, rack);
    if (unseen.length <= 14) break; // pre-endgame cutoff

    const next = moveHistory[i + 1];
    const challengedOff = next && next.word === 'Lost challenge' && next.player === entry.player;
    if (challengedOff || entry.word === 'Pass' || side === 0 || !RACK_OK.test(rack) || rack.length < 7) {
      counts.skipped++;
      continue;
    }

    let t;
    let s;
    if (entry.tilesExchanged != null) {
      const ex = entry.tilesExchanged.toUpperCase();
      if (!LETTERS_OK.test(ex)) { counts.skipped++; continue; } // "-7": count only, letters unknown
      t = 'x';
      s = exchangeLetterSignature(ex);
    } else {
      const placed = findPlacedTiles(entry.beforeBoard, entry.afterBoard)
        .map(({ row, col }) => ({ row, col, letter: entry.afterBoard[row][col] }));
      if (!placed.length) { counts.skipped++; continue; }
      t = 'p';
      s = placedTilesSignature(placed);
    }

    const playerId = side === 1 ? p1 : p2;
    const blanks = new Set(blanksBefore.map((b) => `${b.row},${b.col}`));
    const row = {
      g: game.id, p: playerId, r: playerId ? ratingFor(playerId, lexicon) : null, lex: lexicon,
      b: encodeBoard(entry.beforeBoard, blanks), rack, pool: unseen.length, t, s,
    };
    if (isBoardEmpty(entry.beforeBoard)) row.e = true;
    if (!out.write(JSON.stringify(row) + '\n')) await new Promise((resolve) => out.once('drain', resolve));
    counts.turns++;
  }
  if (counts.games % 2000 === 0) process.stdout.write(`\rgames ${counts.games}, turns ${counts.turns}`);
}
await new Promise((resolve) => out.end(resolve));
console.log(`\ngames ${counts.games} (${counts.noGcg} unreadable), turns ${counts.turns}, skipped ${counts.skipped} -> ${outFile}`);
