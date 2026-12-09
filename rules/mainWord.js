// COPIED FROM whiffers/src/functions/play/moveHistoryFunctions.js (getWordSpan,
// getMainWordSpan) - keep in sync (see rules/README.md). The main word of a
// play: games/engine.js records it on each play (history mainWord), and
// profiles show it for your best play (games/archive.js).

export function getWordSpan(board, row, col, direction) {
  const coords = [];
  let r = row;
  let c = col;

  if (direction === 'horizontal') {
    while (c >= 0 && typeof board[r][c] === 'string') c--;
    c++;
    while (c < board[r].length && typeof board[r][c] === 'string') {
      coords.push({ row: r, col: c });
      c++;
    }
  } else {
    while (r >= 0 && typeof board[r]?.[c] === 'string') r--;
    r++;
    while (r < board.length && typeof board[r]?.[c] === 'string') {
      coords.push({ row: r, col: c });
      r++;
    }
  }
  return coords;
}

// Two or more placed tiles fix the direction themselves; a single tile takes
// the longer of its two words (ties go across).
export function getMainWordSpan(placed, afterBoard) {
  const first = placed[0];
  if (placed.length > 1) {
    const isHorizontal = placed.every(t => t.row === first.row);
    return getWordSpan(afterBoard, first.row, first.col, isHorizontal ? 'horizontal' : 'vertical');
  }
  const horizontalSpan = getWordSpan(afterBoard, first.row, first.col, 'horizontal');
  const verticalSpan = getWordSpan(afterBoard, first.row, first.col, 'vertical');
  return horizontalSpan.length >= verticalSpan.length ? horizontalSpan : verticalSpan;
}

// The main word itself, as letters.
export function getMainWord(placed, afterBoard) {
  if (!placed?.length) return '';
  return getMainWordSpan(placed, afterBoard).map(({ row, col }) => afterBoard[row][col]).join('');
}
