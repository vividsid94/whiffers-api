// Placement and scoring for Daily Starter's small board. The normal games'
// rules (rules/) are written for 15x15; these work on any square board, and
// test/mini.test.js checks them against the Go engine's own scores.
//
// A board here is Go's format: rows of cells, '' for empty, a capital for a
// tile, a small letter for a blank.

import { letterScores } from '../rules/scoreFunctions.js';

const BINGO_BONUS = 50; // all 7 tiles, as in every other game

const LETTER_TIMES = { DLS: 2, TLS: 3 };
const WORD_TIMES = { DWS: 2, TWS: 3 };

export const tileValue = (cell) => (cell >= 'a' && cell <= 'z' ? 0 : letterScores[cell] ?? 0);

export function premiumMap(premiums) {
  return new Map(premiums.map((p) => [`${p.row},${p.col}`, p.type]));
}

// The board with `tiles` ({ row, col, letter, isBlank }) laid on it.
export function layTiles(board, tiles) {
  const next = board.map((row) => [...row]);
  for (const t of tiles) next[t.row][t.col] = t.isBlank ? t.letter.toLowerCase() : t.letter;
  return next;
}

// The squares of the word through (row, col), one way (dr, dc).
function wordThrough(board, row, col, dr, dc) {
  const at = (r, c) => board[r]?.[c] || '';
  while (at(row - dr, col - dc)) { row -= dr; col -= dc; }
  const squares = [];
  for (; at(row, col); row += dr, col += dc) squares.push({ row, col });
  return squares;
}

// Looks at a play: { error } if it can't go there, or
// { words: [{ word, squares, score }], score }, the main word first.
// Whether the words are real is the caller's check.
export function readPlay(board, premiums, tiles) {
  const seen = new Set();
  for (const t of tiles) {
    const key = `${t.row},${t.col}`;
    if (board[t.row]?.[t.col] === undefined) return { error: 'That square is off the board' };
    if (board[t.row][t.col] || seen.has(key)) return { error: 'That square is taken' };
    seen.add(key);
  }
  if (tiles.length === 0) return { error: 'No tiles placed' };

  const after = layTiles(board, tiles);
  const [first] = tiles;
  const sameRow = tiles.every((t) => t.row === first.row);
  const sameCol = tiles.every((t) => t.col === first.col);
  if (!sameRow && !sameCol) return { error: 'Tiles must be placed in a straight line' };

  const across = wordThrough(after, first.row, first.col, 0, 1);
  const down = wordThrough(after, first.row, first.col, 1, 0);
  // One tile takes the longer of its two words; ties go across.
  const main = tiles.length > 1 ? (sameRow ? across : down) : (across.length >= down.length ? across : down);
  const inMain = new Set(main.map((s) => `${s.row},${s.col}`));
  if (tiles.some((t) => !inMain.has(`${t.row},${t.col}`))) return { error: 'Gaps between tiles are not allowed' };

  const mainAcross = main === across;
  const spans = [main, ...tiles.map((t) => wordThrough(after, t.row, t.col, mainAcross ? 1 : 0, mainAcross ? 0 : 1))]
    .filter((squares) => squares.length > 1);
  // The board always has words on it, so every play must touch one.
  const touches = spans.some((squares) => squares.some((s) => board[s.row][s.col]));
  if (!touches) return { error: 'Your word must connect to the tiles on the board' };

  const words = spans.map((squares) => {
    let sum = 0;
    let times = 1;
    let word = '';
    for (const { row, col } of squares) {
      const cell = after[row][col];
      const premium = seen.has(`${row},${col}`) ? premiums.get(`${row},${col}`) : null;
      sum += tileValue(cell) * (LETTER_TIMES[premium] ?? 1);
      times *= WORD_TIMES[premium] ?? 1;
      word += cell.toUpperCase();
    }
    return { word, squares, score: sum * times };
  });
  const score = words.reduce((sum, w) => sum + w.score, 0) + (tiles.length === 7 ? BINGO_BONUS : 0);
  return { words, score };
}
