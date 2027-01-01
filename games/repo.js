// Postgres storage for server-run games. One row per game; the whole engine
// state lives in `state` (JSONB). Every write is a compare-and-swap on
// `version`, so two tabs (or a retry racing the original) can never both
// land a move - the loser gets null back and routes.js answers 409.

export async function ensureGamesSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games (
      id                  UUID PRIMARY KEY,
      token_hash          BYTEA NOT NULL,
      mode                TEXT NOT NULL,
      lexicon             TEXT NOT NULL,
      opponent_id         TEXT NOT NULL,
      daily_date          DATE,
      engine_version      INTEGER NOT NULL,
      state               JSONB NOT NULL,
      version             INTEGER NOT NULL DEFAULT 0,
      status              TEXT NOT NULL DEFAULT 'active',
      last_client_move_id TEXT,
      last_response       JSONB,
      final_p1            INTEGER,
      final_p2            INTEGER,
      winner              TEXT,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      ended_at            TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_games_updated_at ON games(updated_at);
    CREATE INDEX IF NOT EXISTS idx_games_daily ON games(daily_date) WHERE mode = 'daily';
    -- The signed-in player (if any), so the finished game can be saved to
    -- their account (games/archive.js).
    ALTER TABLE games ADD COLUMN IF NOT EXISTS user_id TEXT;
    ALTER TABLE games ADD COLUMN IF NOT EXISTS user_name TEXT;
    -- A signed-in player's games still going ("Your games", the 3-game cap).
    CREATE INDEX IF NOT EXISTS idx_games_user_active ON games(user_id) WHERE status = 'active';
  `);
}

export async function insertGame(pool, { id, tokenHash, mode, lexicon, opponentId, dailyDate, state, userId = null, userName = null }) {
  await pool.query(
    `INSERT INTO games (id, token_hash, mode, lexicon, opponent_id, daily_date, engine_version, state, user_id, user_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, tokenHash, mode, lexicon, opponentId, dailyDate, state.engineVersion, state, userId, userName],
  );
}

export async function loadGame(pool, id) {
  const { rows } = await pool.query(
    'SELECT id, token_hash, state, version, last_client_move_id, last_response, user_id, user_name FROM games WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

// Returns the new version, or null if someone else wrote first.
// cache (a human move): { clientMoveId, response } - the move's idempotency
// cache, written in the same UPDATE so a move costs one database write. The
// response already carries the new version (always expectedVersion + 1).
export async function saveGame(pool, id, expectedVersion, state, cache = null) {
  const ended = state.ended;
  const { rows } = await pool.query(
    `UPDATE games SET
       state = $3::jsonb || jsonb_build_object('cheese', COALESCE(state->'cheese', '{}'::jsonb) || COALESCE($3::jsonb->'cheese', '{}'::jsonb)),
       version = version + 1,
       status = $4,
       final_p1 = $5, final_p2 = $6, winner = $7,
       ended_at = CASE WHEN $4 = 'ended' THEN COALESCE(ended_at, now()) ELSE NULL END,
       updated_at = now(),
       last_client_move_id = COALESCE($8, last_client_move_id),
       last_response = COALESCE($9, last_response)
     WHERE id = $1 AND version = $2
     RETURNING version`,
    [
      id, expectedVersion, state, ended ? 'ended' : 'active',
      ended ? state.final.player1Score : null,
      ended ? state.final.player2Score : null,
      ended ? state.final.winner : null,
      cache?.clientMoveId ?? null,
      cache?.response ?? null,
    ],
  );
  return rows[0]?.version ?? null;
}

// Marks the player (seat 1) as having used help mid-game (games/cheese.js)
// WITHOUT bumping the version: the browser's next move still carries the
// version it last saw, and a bump here made that move look like it came
// from a stale tab ("This game moved on in another tab"). saveGame keeps
// the mark when a move lands after it. Returns true if the game was marked.
export async function markGameCheese(pool, id) {
  const { rowCount } = await pool.query(
    `UPDATE games SET state = jsonb_set(state, '{cheese}', COALESCE(state->'cheese', '{}'::jsonb) || '{"1": true}'::jsonb)
     WHERE id = $1 AND status = 'active'`,
    [id],
  );
  return rowCount > 0;
}

// Unfinished games with a server clock (games/botClock.js) where it's the
// player's turn - the timeout sweep checks each one's time. At most `limit`.
export async function findClockedGames(pool, limit = 500) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name FROM games
     WHERE status = 'active' AND state ? 'clock' AND (state->>'currentPlayer') = '1'
     ORDER BY updated_at LIMIT $1`,
    [limit],
  );
  return rows;
}

// Unfinished clocked games stuck on Wally's turn for over `seconds` - the
// browser asks for his reply, so this is a tab closed right after your move
// (or before his opening one). abandoned.js plays them. At most `limit`.
export async function findOverdueBotTurns(pool, seconds, limit = 100) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name FROM games
     WHERE status = 'active' AND state ? 'clock' AND (state->>'currentPlayer') = '2'
       AND updated_at < now() - make_interval(secs => $1)
     ORDER BY updated_at LIMIT $2`,
    [seconds, limit],
  );
  return rows;
}

// A signed-in player's unfinished games against a bot that have a server
// clock (so not the Daily, and not games from before the clock), oldest
// first - "Your games" and the 3-game cap (routes.js).
export async function findActiveGamesForUser(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name, mode, opponent_id FROM games
     WHERE status = 'active' AND user_id = $1 AND mode <> 'daily' AND state ? 'clock'
     ORDER BY created_at`,
    [userId],
  );
  return rows;
}

// A signed-in player's unfinished Dailies (any day): in "Your games", but
// not part of the cap.
export async function findActiveDailiesForUser(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name, mode, opponent_id FROM games
     WHERE status = 'active' AND user_id = $1 AND mode = 'daily' AND state ? 'clock'
     ORDER BY created_at`,
    [userId],
  );
  return rows;
}

// A signed-in player's unfinished Daily for a day (the first, if there are
// several from before starting again went back to it), or null.
export async function findUnfinishedDaily(pool, userId, dailyDate) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name FROM games
     WHERE status = 'active' AND user_id = $1 AND mode = 'daily' AND daily_date = $2
     ORDER BY created_at LIMIT 1`,
    [userId, dailyDate],
  );
  return rows[0] ?? null;
}

// Bot games someone signed in has played in since `since` (ms), for the
// live list (games/watch.js). Never the Daily: everyone gets the same tiles.
export async function findLiveGames(pool, since, limit) {
  const { rows } = await pool.query(
    `SELECT id, state, version, user_id, user_name, mode, opponent_id, updated_at FROM games
     WHERE status = 'active' AND updated_at >= $1 AND user_id IS NOT NULL AND mode <> 'daily' AND state ? 'clock'
     ORDER BY updated_at DESC LIMIT $2`,
    [new Date(since), limit],
  );
  return rows;
}

// One bot game by id, for someone watching it.
export async function loadLiveGame(pool, id) {
  const { rows } = await pool.query(
    'SELECT id, state, version, user_id, user_name, mode, opponent_id, updated_at FROM games WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

// One game by id, for a replay (games/replays.js) - no token needed, so
// only an ended game is ever used from it.
export async function getGameForReplay(pool, id) {
  const { rows } = await pool.query('SELECT id, state, status, user_id, user_name FROM games WHERE id = $1', [id]);
  return rows[0] ?? null;
}

// Finished games are kept a month, abandoned ones two weeks.
export async function cleanupGames(pool) {
  const { rowCount } = await pool.query(`
    DELETE FROM games
    WHERE (status = 'ended' AND updated_at < now() - interval '30 days')
       OR (status = 'active' AND updated_at < now() - interval '14 days')
  `);
  return rowCount;
}
