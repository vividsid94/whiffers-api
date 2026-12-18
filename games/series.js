// Series: a game and its rematches, grouped. Each rematch carries the
// series on: its id (the first game's id) and the score of the games before
// it. Kept on the game's own state, so it's saved with it (archive.js) and
// needs no table of its own. Streaks don't use this - they're per game.
//
//   state.series = { id, game, score: { 1, 2, draws } }
//     game:  this game's number in the series (the first game has no
//            state.series; its rematch is game 2)
//     score: games won by each seat before this one

const winnerSeat = (final) => (final?.winner === 'player' ? 1 : final?.winner === 'bot' ? 2 : null);

// The score including this game, once it's over.
export function seriesScore(state) {
  const base = state.series?.score ?? { 1: 0, 2: 0, draws: 0 };
  if (!state.ended) return { ...base };
  const w = winnerSeat(state.final);
  return w ? { ...base, [w]: base[w] + 1 } : { ...base, draws: base.draws + 1 };
}

// The series a rematch of this finished game belongs to.
export function nextSeries(prevId, prevState) {
  return {
    id: prevState.series?.id ?? prevId,
    game: (prevState.series?.game ?? 1) + 1,
    score: seriesScore(prevState),
  };
}

// For the browser, from one seat's side. null for a game that isn't part
// of a series yet.
export function seriesView(state, seat = 1) {
  if (!state.series) return null;
  const score = seriesScore(state);
  const opp = seat === 1 ? 2 : 1;
  return { id: state.series.id, game: state.series.game, you: score[seat], them: score[opp], draws: score.draws };
}
