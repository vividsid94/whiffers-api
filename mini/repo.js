// Postgres storage for Daily Starter: its own table, so these games never
// reach anyone's record, win rate or averages. Saves are a compare-and-swap
// on `version`, like games/repo.js.

export async function ensureMiniSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mini_games (
      id                  UUID PRIMARY KEY,
      token_hash          BYTEA NOT NULL,
      user_id             TEXT,
      day                 TEXT NOT NULL,
      state               JSONB NOT NULL,
      version             INTEGER NOT NULL DEFAULT 0,
      status              TEXT NOT NULL DEFAULT 'active',
      last_client_move_id TEXT,
      margin              INTEGER,
      won                 BOOLEAN,
      counts              BOOLEAN,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      ended_at            TIMESTAMPTZ
    )`);
  // Your first finished game of a day is the one that counts: one each.
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_mini_games_counts ON mini_games(user_id, day) WHERE counts');
  await pool.query("CREATE INDEX IF NOT EXISTS idx_mini_games_going ON mini_games(user_id, day) WHERE status = 'active'");
  await pool.query('CREATE INDEX IF NOT EXISTS idx_mini_games_day ON mini_games(day) WHERE counts');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_mini_games_updated ON mini_games(updated_at)');
}

const COLUMNS = 'id, token_hash, user_id, day, state, version, last_client_move_id, counts';

export async function insertMini(pool, { id, tokenHash, userId, state }) {
  const { rows } = await pool.query(
    `INSERT INTO mini_games (id, token_hash, user_id, day, state) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
    [id, tokenHash, userId, state.day, state],
  );
  return rows[0];
}

export async function loadMini(pool, id) {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM mini_games WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

// A signed-in player's game for a day: the one they're in the middle of, or
// else the finished one that counts.
export async function findMini(pool, userId, day) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM mini_games WHERE user_id = $1 AND day = $2 AND (status = 'active' OR counts)
     ORDER BY status = 'active' DESC, updated_at DESC LIMIT 1`,
    [userId, day],
  );
  return rows[0] ?? null;
}

// A player's games that count, one a day, newest first: for the daily streak
// and their profile.
export async function countedMinis(pool, userId) {
  const { rows } = await pool.query(
    `SELECT day, won, ended_at, state->>'endReason' AS end_reason FROM mini_games
     WHERE user_id = $1 AND counts ORDER BY day DESC`,
    [userId],
  );
  return rows.map((r) => ({ day: r.day, won: r.won, endedAt: new Date(r.ended_at).getTime(), endReason: r.end_reason }));
}

// Everyone's games that count for these days, for the leaderboard.
export async function countedBetween(pool, from, to) {
  const { rows } = await pool.query(
    `SELECT user_id, day, margin, ended_at, state->>'endReason' AS end_reason FROM mini_games
     WHERE counts AND day BETWEEN $1 AND $2`,
    [from, to],
  );
  return rows.map((r) => ({ userId: r.user_id, day: r.day, margin: r.margin, endedAt: new Date(r.ended_at).getTime(), endReason: r.end_reason }));
}

// Returns the row as saved, or null if something else was saved first.
export async function saveMini(pool, row, state, clientMoveId = null) {
  try {
    return await write(pool, row, state, clientMoveId, true);
  } catch (err) {
    // Two games of the same day finished at once: the other one counts.
    if (err.code !== '23505') throw err;
    return write(pool, row, state, clientMoveId, false);
  }
}

async function write(pool, row, state, clientMoveId, mayCount) {
  const { rows } = await pool.query(
    `UPDATE mini_games SET
       state = $3, version = version + 1, updated_at = now(),
       last_client_move_id = COALESCE($4::text, last_client_move_id),
       status = CASE WHEN $5::boolean THEN 'ended' ELSE 'active' END,
       margin = $6::int, won = $7::boolean,
       ended_at = CASE WHEN $5::boolean THEN COALESCE(ended_at, now()) END,
       counts = CASE
         WHEN NOT $5::boolean OR user_id IS NULL THEN NULL
         ELSE COALESCE(counts, $8::boolean AND NOT EXISTS (
           SELECT 1 FROM mini_games o WHERE o.user_id = mini_games.user_id AND o.day = mini_games.day AND o.counts))
       END
     WHERE id = $1 AND version = $2
     RETURNING ${COLUMNS}`,
    [row.id, row.version, state, clientMoveId, state.ended, state.final?.margin ?? null, state.final?.won ?? null, mayCount],
  );
  return rows[0] ?? null;
}

// The words you could have played, worked out after the game was saved. Not
// a move, so the version stays.
export async function saveRecap(pool, id, recap) {
  await pool.query("UPDATE mini_games SET state = jsonb_set(state, '{recap}', $2::jsonb) WHERE id = $1", [id, JSON.stringify(recap)]);
}

// Games that count are kept (countedMinis). Others go: finished
// ones after a month, unfinished ones after two weeks.
export async function cleanupMini(pool) {
  await pool.query(`
    DELETE FROM mini_games
    WHERE (status = 'ended' AND counts IS NOT TRUE AND updated_at < now() - interval '30 days')
       OR (status = 'active' AND updated_at < now() - interval '14 days')`);
}
