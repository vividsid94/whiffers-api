// COPIED FROM whiffers/src/functions/play/opponents.js (ids, ranks, personas
// and pickCandidateAtRank only - the faces and lines stay in the frontend) -
// keep in sync (see rules/README.md).

// Ids stay as they were (saved games and in-progress games keep theirs);
// only the names changed 2026-12-08: Beginner -> Rookie, Intermediate -> Pro.
export const OPPONENTS = [
  { id: 'beginner', name: 'Rookie', rank: 15 },
  { id: 'intermediate', name: 'Pro', rank: 5 },
  { id: 'allstar', name: 'All-Star', rank: 3, allStar: true },
  { id: 'diana', name: 'Diana', persona: 'diana' },
  { id: 'wally', name: 'Wally', rank: 1 },
  // Winny (2026-12-12): her whole move comes from Go's /winny-move (the W0.6
  // defense formula, scrabble-move-generator winny.go), like the Film Room.
  { id: 'winny', name: 'Winny', winny: true },
  // BS-only bluffers (2026-12-16, whiffers/BS_PLAN.md step 5): Go's move at
  // their rank, then their own dials in games/bsBrain.js (BS_DIALS).
  { id: 'vera', name: 'Vera', rank: 2, bsOnly: true },
  { id: 'bea', name: 'Bea', rank: 4, bsOnly: true },
  { id: 'ace', name: 'Ace', rank: 1, bsOnly: true },
  // Retired 2026-12-08 (too close to Rookie): off the picker, but games
  // already going can still be finished.
  { id: 'novice', name: 'Novice', rank: 30, retired: true },
];

export const DEFAULT_OPPONENT_ID = 'wally';

export function getOpponent(id) {
  return OPPONENTS.find(o => o.id === id) ?? null;
}

// candidates are best-first. When there are fewer than `rank` of them (late
// game), play the weakest one available rather than jumping to the best.
export function pickCandidateAtRank(candidates, rank) {
  return candidates[Math.min(rank, candidates.length) - 1];
}

// The move a rank-based level plays from a best-first candidate list.
// All-Star plays one of the top three at random, except that it never
// passes up a bingo: if its pick isn't one and a bingo is on the list, it
// plays the best bingo instead.
const isBingoCandidate = (m) => !!m && !m.isExchange && (m.tiles ?? []).filter((t) => t.isNew).length === 7;
export function pickBotMove(opponent, candidates, random = Math.random) {
  if (!opponent?.allStar) return pickCandidateAtRank(candidates, opponent?.rank ?? 1);
  const pick = pickCandidateAtRank(candidates, 1 + Math.floor(random() * 3));
  return isBingoCandidate(pick) ? pick : (candidates.find(isBingoCandidate) ?? pick);
}

// How many candidates to ask Go for: enough to reach the level's rank, and
// for All-Star enough to spot a lower-ranked bingo.
export const candidatesNeeded = (opponent) => (opponent?.allStar ? 40 : Math.max(5, opponent?.rank ?? 1));

