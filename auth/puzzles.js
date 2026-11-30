// Puzzle results (whiffers/PUZZLE_DIFFICULTY_PLAN.md, profile Puzzles card).
// Puzzles run in the browser; when a signed-in player finishes one, the page
// reports how it went and it's saved here.
//
//   Equity  - solved if they found Wally's move before pressing Skip
//             (hints and wrong guesses allowed); Skip is a miss.
//   Endgame - solved if they found the first move of the line before
//             pressing Reveal; Reveal is a miss.
// Leaving part-way through isn't reported at all.
//
// Two tables, declared as a Better Auth plugin schema (like userData.js) so
// the same boot-time migration makes them in Postgres and local PGlite:
//   puzzleResult - one row per finished puzzle, with the detail (hints,
//                  wrong guesses, time) for retuning difficulty later;
//   puzzleStats  - each player's running totals, for the profile.
//
// It's an honour system - the browser has the answer - which is fine for
// stats nobody competes on. A limit stops a runaway page flooding it.

export const puzzlesPlugin = () => ({
  id: 'whiffers-puzzles',
  schema: {
    puzzleResult: {
      fields: {
        userId: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
        kind: { type: 'string', required: true }, // 'equity' | 'endgame'
        difficulty: { type: 'string', required: false }, // 'easy' | 'medium' | 'hard' | null
        solved: { type: 'boolean', required: true },
        hints: { type: 'number', required: true },
        wrongGuesses: { type: 'number', required: true },
        ms: { type: 'number', required: true },
        lexicon: { type: 'string', required: false },
        createdAt: { type: 'date', required: true },
      },
    },
    puzzleStats: {
      fields: {
        userId: { type: 'string', required: true, unique: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
        data: { type: 'json', required: true },
        updatedAt: { type: 'date', required: true },
      },
    },
  },
});

export const PUZZLE_KINDS = ['equity', 'endgame'];
export const PUZZLE_DIFFICULTIES = ['easy', 'medium', 'hard'];
const MAX_HINTS = 5;
// At most this many results per player per minute.
export const RESULTS_PER_MINUTE = 20;

const int = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);

// A reported result, checked and trimmed - or null if it isn't one.
export function cleanResult(input) {
  if (!input || typeof input !== 'object') return null;
  if (!PUZZLE_KINDS.includes(input.kind) || typeof input.solved !== 'boolean') return null;
  return {
    kind: input.kind,
    // Endgames aren't tagged; an untagged equity puzzle (an older move
    // generator) still counts, as "untagged".
    difficulty: input.kind === 'equity' && PUZZLE_DIFFICULTIES.includes(input.difficulty) ? input.difficulty : null,
    solved: input.solved,
    hints: input.kind === 'equity' ? int(input.hints, MAX_HINTS) : 0,
    wrongGuesses: int(input.wrongGuesses, 999),
    ms: int(input.ms, 24 * 60 * 60 * 1000),
    lexicon: typeof input.lexicon === 'string' && /^[A-Z0-9]{2,12}$/.test(input.lexicon) ? input.lexicon : null,
  };
}

const tally = () => ({ tried: 0, solved: 0, clean: 0 });

// Totals as the profile shows them. `clean` = solved without hints.
export function emptyPuzzleStats() {
  return {
    equity: { easy: tally(), medium: tally(), hard: tally(), untagged: tally() },
    endgame: { tried: 0, solved: 0 },
  };
}

// Stored totals, with anything missing filled in.
function cleanStats(data) {
  const out = emptyPuzzleStats();
  if (!data || typeof data !== 'object') return out;
  for (const level of [...PUZZLE_DIFFICULTIES, 'untagged']) {
    const t = data.equity?.[level];
    if (t) out.equity[level] = { tried: int(t.tried, 1e9), solved: int(t.solved, 1e9), clean: int(t.clean, 1e9) };
  }
  if (data.endgame) out.endgame = { tried: int(data.endgame.tried, 1e9), solved: int(data.endgame.solved, 1e9) };
  return out;
}

export function addResult(stats, r) {
  const out = cleanStats(stats);
  if (r.kind === 'endgame') {
    out.endgame.tried++;
    if (r.solved) out.endgame.solved++;
    return out;
  }
  const t = out.equity[r.difficulty ?? 'untagged'];
  t.tried++;
  if (r.solved) {
    t.solved++;
    if (r.hints === 0) t.clean++;
  }
  return out;
}

async function adapterOf(auth) { return (await auth.$context).adapter; }

export async function readPuzzleStats(auth, userId) {
  const row = await (await adapterOf(auth)).findOne({ model: 'puzzleStats', where: [{ field: 'userId', value: userId }] });
  if (!row) return emptyPuzzleStats();
  return cleanStats(typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
}

// Saves one result and updates the player's totals. Returns the new totals.
export async function recordPuzzleResult(auth, userId, result, now = new Date()) {
  const adapter = await adapterOf(auth);
  await adapter.create({ model: 'puzzleResult', data: { userId, ...result, createdAt: now } });
  const row = await adapter.findOne({ model: 'puzzleStats', where: [{ field: 'userId', value: userId }] });
  const stored = row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null;
  const data = addResult(stored, result);
  if (row) await adapter.update({ model: 'puzzleStats', where: [{ field: 'userId', value: userId }], update: { data, updatedAt: now } });
  else await adapter.create({ model: 'puzzleStats', data: { userId, data, updatedAt: now } });
  return data;
}

// Per-player limit on reports: true if this one is allowed.
export function createPuzzleLimiter({ perMinute = RESULTS_PER_MINUTE, clock = () => Date.now() } = {}) {
  const recent = new Map();
  return (userId) => {
    const now = clock();
    const times = (recent.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= perMinute) { recent.set(userId, times); return false; }
    times.push(now);
    recent.set(userId, times);
    if (recent.size > 10_000) recent.clear(); // never grows without bound
    return true;
  };
}
