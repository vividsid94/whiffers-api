// GCG parsing and board helpers for cross-tables annotated games, shared by
// index.js's equity-loss batch and scripts/difficulty (puzzle difficulty,
// whiffers/PUZZLE_DIFFICULTY_PLAN.md). Moved here unchanged from index.js.
//
// Every helper is a copy of a pure function in the whiffers frontend repo -
// see each one's own "Copied from" note.

// Copied from whiffers/src/data/staticData.js.
export const letterLookup = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, I: 9, J: 10, K: 11, L: 12, M: 13, N: 14, O: 15 };
export const origPool = 'AAAAAAAAABBCCDDDDEEEEEEEEEEEEFFGGGHHIIIIIIIIIJKLLLLMMNNNNNNOOOOOOOOPPQRRRRRRSSSSTTTTTTUUUUVVWWXYYZ??';
export const origBoard = `[    [4,0,0,1,0,0,0,4,0,0,0,1,0,0,4],
    [0,3,0,0,0,2,0,0,0,2,0,0,0,3,0],
    [0,0,3,0,0,0,1,0,1,0,0,0,3,0,0],
    [1,0,0,3,0,0,0,1,0,0,0,3,0,0,1],
    [0,0,0,0,3,0,0,0,0,0,3,0,0,0,0],
    [0,2,0,0,0,2,0,0,0,2,0,0,0,2,0],
    [0,0,1,0,0,0,1,0,1,0,0,0,1,0,0],
    [4,0,0,1,0,0,0,5,0,0,0,1,0,0,4],
    [0,0,1,0,0,0,1,0,1,0,0,0,1,0,0],
    [0,2,0,0,0,2,0,0,0,2,0,0,0,2,0],
    [0,0,0,0,3,0,0,0,0,0,3,0,0,0,0],
    [1,0,0,3,0,0,0,1,0,0,0,3,0,0,1],
    [0,0,3,0,0,0,1,0,1,0,0,0,3,0,0],
    [0,3,0,0,0,2,0,0,0,2,0,0,0,3,0],
    [4,0,0,1,0,0,0,4,0,0,0,1,0,0,4]]`;

// Copied from whiffers/src/functions/gcgParser.js's own parseGCGToMoveHistory
// and its private helpers - see that file for the full rationale on every
// format quirk handled below (verified directly against real cross-tables
// games, not guessed). Only the imports changed (origBoard/letterLookup are
// module-level consts here instead of a staticData.js import).
export function freshBoard() {
  return JSON.parse(origBoard).map((row) => row.map(Number));
}
export function cloneBoard(board) {
  return board.map((row) => [...row]);
}
// NOTE: this diverges from gcgParser.js's own parseHeader in one way -
// that function only keeps the full display name and discards the short
// username token (\S+) that precedes it, since whiffers' own moveHistory
// already re-labels every entry with the display name (see
// parseGCGToMoveHistory below, which does the same here). But a GCG move
// line itself (">username: ...") is keyed by that SHORT username, not the
// display name - computeGameEquity needs the username to know which
// entries are its own turns, so both are captured here.
export function parseGcgHeader(lines) {
  let player1Name = null;
  let player2Name = null;
  let player1Username = null;
  let player2Username = null;
  let lexicon = null;
  for (const line of lines) {
    let m;
    if ((m = line.match(/^#player1\s+(\S+)\s+(.+)$/))) { player1Username = m[1]; player1Name = m[2].trim(); }
    else if ((m = line.match(/^#player2\s+(\S+)\s+(.+)$/))) { player2Username = m[1]; player2Name = m[2].trim(); }
    else if ((m = line.match(/^#lexicon\s+(\S+)/))) lexicon = m[1];
  }
  return { player1Name, player2Name, player1Username, player2Username, lexicon };
}
export function decodePosition(field) {
  let m = field.match(/^(\d+)([A-O])$/);
  if (m) return { row: Number(m[1]) - 1, col: letterLookup[m[2]] - 1, isHorizontal: true };
  m = field.match(/^([A-O])(\d+)$/);
  if (m) return { row: Number(m[2]) - 1, col: letterLookup[m[1]] - 1, isHorizontal: false };
  return null;
}
export function parseLeadingInt(token) {
  const m = (token || '').match(/^\+?(\d+)/);
  return m ? Number(m[1]) : NaN;
}
export function classifyAndParseTokens(rest) {
  const trimmed = rest.trim();
  if (trimmed.includes('(')) {
    const m = trimmed.match(/^(\S*)\s*\(([^)]*)\)\s*\+?(-?\d+)\s+(\d+)/);
    if (m) {
      return { type: 'endgameBonus', rack: m[1], tiles: m[2], score: Number(m[3]), total: Number(m[4]) };
    }
  }
  const tokens = trimmed.split(/\s+/);
  const rack = tokens[0];
  const second = tokens[1] || '';
  if (second === '--') {
    return { type: 'challenge', rack };
  }
  if (second.startsWith('-')) {
    const tiles = second.slice(1);
    const score = parseLeadingInt(tokens[2]);
    const total = parseLeadingInt(tokens[3]);
    return tiles === ''
      ? { type: 'pass', rack, score, total }
      : { type: 'exchange', rack, tilesExchanged: tiles, score, total };
  }
  return {
    type: 'play', rack, position: second, word: tokens[2],
    score: parseLeadingInt(tokens[3]), total: parseLeadingInt(tokens[4]),
  };
}
export function parseMoveLine(line) {
  const m = line.match(/^>(\S+):\s*(.*)$/);
  if (!m) return null;
  const parsed = classifyAndParseTokens(m[2]);
  return parsed ? { ...parsed, player: m[1] } : null;
}

// Returns { moveHistory, blankTiles, player1Name, player2Name,
// player1Username, player2Username, lexicon } - see gcgParser.js's own
// JSDoc for the exact moveHistory entry shape (note: every entry's own
// `player` field is the short USERNAME, same as a raw GCG move line's own
// ">username:" token - the two added Username fields here are what let a
// caller map that back to a display name/identity).
export function parseGCGToMoveHistory(gcgText) {
  const lines = (gcgText || '').replace(/\r\n?/g, '\n').split('\n');
  const { player1Name, player2Name, player1Username, player2Username, lexicon } = parseGcgHeader(lines);

  let board = freshBoard();
  const blankTiles = [];
  const moveHistory = [];

  for (const line of lines) {
    if (line.startsWith('#note') || !line.startsWith('>')) continue;
    const parsed = parseMoveLine(line);
    if (!parsed) continue;

    if (parsed.type === 'pass') {
      moveHistory.push({
        beforeBoard: cloneBoard(board), afterBoard: cloneBoard(board),
        player: parsed.player, score: 0, rack: parsed.rack, total: parsed.total, word: 'Pass',
      });
      continue;
    }
    if (parsed.type === 'exchange') {
      moveHistory.push({
        beforeBoard: cloneBoard(board), afterBoard: cloneBoard(board),
        player: parsed.player, score: 0, rack: parsed.rack, total: parsed.total,
        word: 'Exchange', tilesExchanged: parsed.tilesExchanged,
      });
      continue;
    }
    if (parsed.type === 'challenge') {
      const last = moveHistory[moveHistory.length - 1];
      if (last && last.player === parsed.player) {
        board = cloneBoard(last.beforeBoard);
        moveHistory.push({
          beforeBoard: cloneBoard(last.afterBoard), afterBoard: cloneBoard(board),
          player: parsed.player, score: -last.score, rack: parsed.rack,
          total: last.total - last.score, word: 'Lost challenge',
        });
      }
      continue;
    }
    if (parsed.type === 'endgameBonus') {
      const wentOut = parsed.rack === '';
      moveHistory.push({
        beforeBoard: cloneBoard(board), afterBoard: cloneBoard(board),
        player: parsed.player, score: parsed.score, total: parsed.total,
        rack: parsed.rack,
        word: wentOut ? 'Endgame bonus' : 'Rack penalty',
        revealedOpponentRack: wentOut ? parsed.tiles : undefined,
      });
      continue;
    }

    const pos = decodePosition(parsed.position);
    if (!pos) continue;
    const beforeBoard = cloneBoard(board);
    const afterBoard = cloneBoard(board);
    let { row, col } = pos;
    for (let i = 0; i < parsed.word.length; i++) {
      const ch = parsed.word[i];
      if (ch !== '.') {
        const isBlank = ch >= 'a' && ch <= 'z';
        afterBoard[row][col] = ch.toUpperCase();
        if (isBlank) blankTiles.push({ row, col });
      }
      if (pos.isHorizontal) col++; else row++;
    }
    board = afterBoard;
    moveHistory.push({
      beforeBoard, afterBoard,
      player: parsed.player, score: parsed.score, rack: parsed.rack, total: parsed.total,
      word: parsed.word.replace(/\./g, '').toUpperCase(),
    });
  }

  return { moveHistory, blankTiles, player1Name, player2Name, player1Username, player2Username, lexicon };
}

// Copied from whiffers/src/functions/play/moveHistoryFunctions.js.
export function findPlacedTiles(beforeBoard, afterBoard) {
  if (!beforeBoard || !afterBoard) return [];
  const placed = [];
  for (let row = 0; row < afterBoard.length; row++) {
    for (let col = 0; col < afterBoard[row].length; col++) {
      const before = beforeBoard[row]?.[col];
      const after = afterBoard[row]?.[col];
      if (typeof after === 'string' && typeof before !== 'string') {
        placed.push({ row, col });
      }
    }
  }
  return placed;
}
export function placedTilesSignature(cells) {
  return cells.map((t) => `${t.row},${t.col},${t.letter}`).sort().join('|');
}

// Copied from whiffers/src/functions/viewer/computeRetroactivePool.js - the
// full 100-tile set minus every tile on the board minus one rack. Its
// length is "bag + the other player's unseen hand" from whichever rack was
// passed in - exactly the "14 unseen" cutoff quantity, with no separate
// true-bag-count needed (same blended number Viewer's own Ask Wally already
// sends the move generator as poolSize - see resolveAnalysisLexicon's own
// comment for why this app treats the two as one quantity).
export function computeRetroactivePool(board, blankTiles, rack) {
  const remaining = origPool.split('');
  function removeOne(ch) {
    const idx = remaining.indexOf(ch);
    if (idx !== -1) remaining.splice(idx, 1);
  }
  for (let row = 0; row < board.length; row++) {
    for (let col = 0; col < board[row].length; col++) {
      const cell = board[row][col];
      if (typeof cell !== 'string') continue;
      const isBlank = blankTiles.some((b) => b.row === row && b.col === col);
      removeOne(isBlank ? '?' : cell);
    }
  }
  for (const ch of rack) removeOne(ch);
  return remaining;
}

// Copied from whiffers/src/functions/viewer/resolveAnalysisLexicon.js - see
// that file for the full rationale (exact-match against every lexicon
// main-for-scrabble.go now loads, approximate NASPA/Collins-family fallback
// otherwise).
export const SUPPORTED_LEXICONS = ['NWL23', 'CSW24', 'TWL06', 'TWL14', 'OTCWL2016', 'NWL18', 'NWL20', 'WOW24'];
export function resolveAnalysisLexicon(rawLexicon) {
  const normalized = (rawLexicon || '').toUpperCase();
  if (SUPPORTED_LEXICONS.includes(normalized)) {
    return { lexicon: normalized, isApproximate: false };
  }
  const isCollinsFamily = normalized.startsWith('CSW') || normalized.startsWith('SOWPODS') || normalized.startsWith('COLLINS');
  return { lexicon: isCollinsFamily ? 'CSW24' : 'NWL23', isApproximate: true };
}

// Word labels gcgParser.js uses for bookkeeping entries that aren't a real
// rack decision (challenge reversal, end-of-game rack bonus/penalty) - never
// scored, same reasoning Viewer's own drawback-evaluation code excludes them
// for (see whiffers' evaluate.js NON_PLAY_WORDS).
export const NON_DECISION_WORDS = new Set(['Lost challenge', 'Endgame bonus', 'Rack penalty']);

export function exchangeLetterSignature(letters) {
  return [...letters].sort().join('');
}

// True only when every cell is still a plain premium-square number (no
// letter string placed anywhere yet) - the one condition under which
// board[r][c]===board[c][r] everywhere is actually guaranteed (both the
// board contents and the standard premium-square layout are themselves
// transposition-symmetric), making a transposed-signature match provably
// valid rather than merely "hasn't coincidentally mismatched in testing."
export function isBoardEmpty(board) {
  return board.every((row) => row.every((cell) => typeof cell !== 'string'));
}
