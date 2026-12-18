// Lane isolation ("Defensive metrics", Whiffers+): of the opponent's
// simulated replies to your move, how many play in the spot you picked, and
// for how much. The move generator's bulk-move-gen does the simulating; this
// matches its replies against the lane here, so the browser only ever gets
// the answer (engine/routes.js, gate 'defense').
//
// lane.mode:
//   'cells'  - exactly the picked squares: same number of new tiles, all on
//              them (a partial overlap or an extra letter doesn't count).
//   'row' / 'column' - the reply runs along that row/column: 2+ of its new
//              tiles in it (1 would count every crossing vertical play).
// minScore (optional): only replies scoring at least this.

export const MAX_LANE_ITERATIONS = 1000;

export function parseLane(lane) {
  if (!lane || typeof lane !== 'object') return null;
  const inBoard = (n) => Number.isInteger(n) && n >= 0 && n < 15;
  if (lane.mode === 'row' || lane.mode === 'column') return inBoard(lane.index) ? { mode: lane.mode, index: lane.index } : null;
  if (lane.mode === 'cells' && Array.isArray(lane.cells) && lane.cells.length > 0 && lane.cells.length <= 15
    && lane.cells.every((c) => c && inBoard(c.row) && inBoard(c.col))) {
    return { mode: 'cells', keys: new Set(lane.cells.map((c) => `${c.row},${c.col}`)) };
  }
  return null;
}

export function laneResult(iterationDetails, lane, minScore = null) {
  let matchCount = 0;
  let scoreSum = 0;
  let sample = null;
  const details = Array.isArray(iterationDetails) ? iterationDetails : [];
  for (const it of details) {
    const move = it?.opponentMove;
    if (!move || !Array.isArray(move.tiles)) continue;
    const newTiles = move.tiles.filter((t) => t.isNew);
    const isMatch = lane.mode === 'row'
      ? newTiles.filter((t) => t.row === lane.index).length >= 2
      : lane.mode === 'column'
        ? newTiles.filter((t) => t.col === lane.index).length >= 2
        : newTiles.length === lane.keys.size && newTiles.every((t) => lane.keys.has(`${t.row},${t.col}`));
    if (!isMatch) continue;
    if (minScore != null && move.score < minScore) continue;
    matchCount++;
    scoreSum += move.score;
    sample = newTiles.map((t) => ({ row: t.row, col: t.col, letter: t.letter, isBlank: !!t.isBlank }));
  }
  const totalIterations = details.length;
  return {
    matchCount,
    totalIterations,
    percentage: totalIterations > 0 ? (matchCount / totalIterations) * 100 : 0,
    averageScore: matchCount > 0 ? scoreSum / matchCount : 0,
    sample, // the last matching reply's new tiles, for the board
  };
}
