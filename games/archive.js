// Saved games: every finished game with at least one signed-in player is
// kept permanently, attached to each signed-in player's account - games
// against bots (games/routes.js) and multiplayer games (mp/routes.js).
// The player's game history (and their profile, later) reads from here.
//
// A record:
// {
//   id,                      the game's own id
//   source: 'bot' | 'mp' | 'film',   film: two bots (film/), watchedBy = who hit Watch
//   mode, lexicon, dailyDate,
//   seats: { 1: Seat, 2: Seat }   Seat = { userId, name, guest, botId }
//                                 (a guest's name is always stored as "Guest")
//   settings,                 multiplayer clock settings, or null
//   state,                    the finished engine state (board, racks, every
//                             move, the final result, Drawbacks) - enough to
//                             replay the game from either side
//   endedAt                   epoch ms
// }
//
// Two implementations with the same interface: Postgres for the service,
// memory for tests and local dev.

import { getMainWord } from '../rules/mainWord.js';
import { toClientSnapshot } from './view.js';
import { featsForSeat } from '../auth/unlocks.js';

export const GUEST_NAME = 'Guest';
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

// Is this record worth keeping? (At least one signed-in player, or a Film
// Room game - two bots, kept for their profiles.)
export const hasAccount = (record) => record.source === 'film' || !!(record.seats[1]?.userId || record.seats[2]?.userId);

// The profile's Games tabs: a list can be cut down to one of these ('people'
// = signed-in players and guests; the last four are modes), so a tab doesn't
// have to page through every game to find its own.
export const ONLY = ['people', 'bots', 'wally', 'classic', 'drawbacks', 'bs', 'daily'];

function isOnly(record, me, only) {
  if (only == null) return true;
  const opponentBot = record.seats[me === 1 ? 2 : 1]?.botId ?? null;
  if (only === 'people') return opponentBot == null;
  if (only === 'bots') return opponentBot != null;
  if (only === 'wally') return opponentBot === 'wally';
  return record.mode === only;
}

// The same in SQL: $1 = whose list, $5 = only; seat1Col = the column that
// says $1 sat in seat 1.
const onlySql = (seat1Col) => {
  const opponentBot = `(CASE WHEN ${seat1Col} = $1 THEN seat2_bot_id ELSE seat1_bot_id END)`;
  return `($5::text IS NULL OR CASE $5::text
             WHEN 'people' THEN ${opponentBot} IS NULL
             WHEN 'bots' THEN ${opponentBot} IS NOT NULL
             WHEN 'wally' THEN ${opponentBot} IS NOT DISTINCT FROM 'wally'
             ELSE mode = $5 END)`;
};

export function createMemoryArchive() {
  const records = new Map();
  return {
    records,
    async save(record) {
      if (!hasAccount(record) || records.has(record.id)) return false;
      records.set(record.id, clone(record));
      return true;
    },
    async listForUser(userId, { limit = 20, before = null, offRecord = null, only = null } = {}) {
      return [...records.values()]
        .filter(r => r.seats[1]?.userId === userId || r.seats[2]?.userId === userId)
        .filter(r => before == null || r.endedAt < before)
        .filter(r => isOnly(r, seatOf(r, userId), only))
        .filter(r => offRecord == null || !!r.state.offRecord === offRecord)
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, limit)
        .map(clone);
    },
    // Every saved game's one-line summary for a player, newest first (for
    // profile stats).
    async linesForUser(userId, { limit = 2000, mode = null } = {}) {
      return [...records.values()]
        .filter(r => r.seats[1]?.userId === userId || r.seats[2]?.userId === userId)
        .filter(r => mode == null || r.mode === mode)
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, limit)
        .map(r => lineFor(r, userId));
    },
    // Everyone's Dailies for these days, for the leaderboard (a Daily's
    // player is always seat 1).
    async dailiesBetween(from, to) {
      return [...records.values()]
        .filter(r => r.mode === 'daily' && r.dailyDate >= from && r.dailyDate <= to && r.seats[1]?.userId)
        .map(r => dailyEntry(r.seats[1].userId, summaryForSeat(r, 1)));
    },
    // Bot profiles: a bot's games, from its side (a bot in both seats
    // counts as seat 1).
    async listForBot(botId, { limit = 20, before = null, offRecord = null, only = null } = {}) {
      return [...records.values()]
        .filter(r => botSeatOf(r, botId))
        .filter(r => before == null || r.endedAt < before)
        .filter(r => isOnly(r, botSeatOf(r, botId), only))
        .filter(r => offRecord == null || !!r.state.offRecord === offRecord)
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, limit)
        .map(clone);
    },
    async linesForBot(botId, { limit = 2000 } = {}) {
      return [...records.values()]
        .filter(r => botSeatOf(r, botId))
        .sort((a, b) => b.endedAt - a.endedAt)
        .slice(0, limit)
        .map(r => lineForSeat(r, botSeatOf(r, botId)));
    },
    // Any saved game by id (games/replays.js).
    async getById(id) {
      const r = records.get(id);
      return r ? clone(r) : null;
    },
    async getForUser(userId, id) {
      const r = records.get(id);
      return r && (r.seats[1]?.userId === userId || r.seats[2]?.userId === userId) ? clone(r) : null;
    },
  };
}

export async function ensureArchiveSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finished_games (
      id             UUID PRIMARY KEY,
      source         TEXT NOT NULL,
      mode           TEXT NOT NULL,
      seat1_user_id  TEXT,
      seat2_user_id  TEXT,
      ended_at       TIMESTAMPTZ NOT NULL,
      data           JSONB NOT NULL
    );
    ALTER TABLE finished_games ADD COLUMN IF NOT EXISTS seat1_line JSONB;
    ALTER TABLE finished_games ADD COLUMN IF NOT EXISTS seat2_line JSONB;
    CREATE INDEX IF NOT EXISTS idx_finished_seat1 ON finished_games(seat1_user_id, ended_at DESC) WHERE seat1_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_finished_seat2 ON finished_games(seat2_user_id, ended_at DESC) WHERE seat2_user_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_finished_daily ON finished_games((data->>'dailyDate')) WHERE mode = 'daily';
    -- Bot profiles: which bot sat where. Older games get theirs from the
    -- saved record (only rows not filled in yet, so this is cheap after the
    -- first run); their stats lines are worked out the first time the bot's
    -- profile loads (linesForBot).
    ALTER TABLE finished_games ADD COLUMN IF NOT EXISTS seat1_bot_id TEXT;
    ALTER TABLE finished_games ADD COLUMN IF NOT EXISTS seat2_bot_id TEXT;
    UPDATE finished_games SET seat1_bot_id = data->'seats'->'1'->>'botId'
      WHERE seat1_bot_id IS NULL AND data->'seats'->'1'->>'botId' IS NOT NULL;
    UPDATE finished_games SET seat2_bot_id = data->'seats'->'2'->>'botId'
      WHERE seat2_bot_id IS NULL AND data->'seats'->'2'->>'botId' IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_finished_bot1 ON finished_games(seat1_bot_id, ended_at DESC) WHERE seat1_bot_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_finished_bot2 ON finished_games(seat2_bot_id, ended_at DESC) WHERE seat2_bot_id IS NOT NULL;
  `);
}

// Which seat a bot played in this game (1 if it played itself), or null.
export const botSeatOf = (record, botId) => (record.seats[1]?.botId === botId ? 1 : record.seats[2]?.botId === botId ? 2 : null);

// The stats line stored for a seat: signed-in players and bots get one.
const storedLine = (record, seat) => (record.seats[seat]?.userId || record.seats[seat]?.botId ? lineForSeat(record, seat) : null);

const fromRow = (row) => (row ? { ...row.data, id: row.id } : null);

export function createPgArchive(pool) {
  return {
    async save(record) {
      if (!hasAccount(record)) return false;
      const { id, ...data } = record;
      const { rowCount } = await pool.query(
        `INSERT INTO finished_games (id, source, mode, seat1_user_id, seat2_user_id, ended_at, data, seat1_line, seat2_line, seat1_bot_id, seat2_bot_id)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO NOTHING`,
        [id, record.source, record.mode, record.seats[1]?.userId ?? null, record.seats[2]?.userId ?? null, record.endedAt, data,
          storedLine(record, 1), storedLine(record, 2), record.seats[1]?.botId ?? null, record.seats[2]?.botId ?? null],
      );
      return rowCount > 0;
    },
    // offRecord: true = only off-the-record games, false = none, null = all.
    async listForUser(userId, { limit = 20, before = null, offRecord = null, only = null } = {}) {
      const { rows } = await pool.query(
        `SELECT id, data FROM finished_games
         WHERE (seat1_user_id = $1 OR seat2_user_id = $1)
           AND ($2::bigint IS NULL OR ended_at < to_timestamp($2 / 1000.0))
           AND ($4::boolean IS NULL OR COALESCE((data->'state'->>'offRecord')::boolean, false) = $4)
           AND ${onlySql('seat1_user_id')}
         ORDER BY ended_at DESC LIMIT $3`,
        [userId, before, limit, offRecord, only],
      );
      return rows.map(fromRow);
    },
    // The stored one-line summaries (worked out when the game was saved), so
    // profile stats don't have to load every whole game.
    async linesForUser(userId, { limit = 2000, mode = null } = {}) {
      const { rows } = await pool.query(
        `SELECT id, CASE WHEN seat1_user_id = $1 THEN seat1_line ELSE seat2_line END AS line
         FROM finished_games WHERE (seat1_user_id = $1 OR seat2_user_id = $1) AND ($3::text IS NULL OR mode = $3)
         ORDER BY ended_at DESC LIMIT $2`,
        [userId, limit, mode],
      );
      const lines = [];
      for (const row of rows) {
        if (row.line?.feats && row.line.v >= 2) { lines.push(row.line); continue; }
        // Saved before lines existed, before lines carried unlock feats, or
        // before the best play's word was its main word (v 2):
        // work it out from the whole game once and store it.
        const record = await this.getForUser(userId, row.id);
        if (!record) continue;
        const line = lineFor(record, userId);
        lines.push(line);
        const col = record.seats[1]?.userId === userId ? 'seat1_line' : 'seat2_line';
        await pool.query(`UPDATE finished_games SET ${col} = $1 WHERE id = $2`, [line, row.id]).catch(() => {});
      }
      return lines;
    },
    async dailiesBetween(from, to) {
      const { rows } = await pool.query(
        `SELECT seat1_user_id, seat1_line FROM finished_games
         WHERE mode = 'daily' AND data->>'dailyDate' BETWEEN $1 AND $2 AND seat1_user_id IS NOT NULL AND seat1_line IS NOT NULL`,
        [from, to],
      );
      return rows.map((r) => dailyEntry(r.seat1_user_id, r.seat1_line));
    },
    // Bot profiles: a bot's games, newest first, and their stats lines (the
    // seat-1 line when the bot played itself). Lines missing from older
    // games are worked out once and stored, as for players.
    async listForBot(botId, { limit = 20, before = null, offRecord = null, only = null } = {}) {
      const { rows } = await pool.query(
        `SELECT id, data FROM finished_games
         WHERE (seat1_bot_id = $1 OR seat2_bot_id = $1)
           AND ($2::bigint IS NULL OR ended_at < to_timestamp($2 / 1000.0))
           AND ($4::boolean IS NULL OR COALESCE((data->'state'->>'offRecord')::boolean, false) = $4)
           AND ${onlySql('seat1_bot_id')}
         ORDER BY ended_at DESC LIMIT $3`,
        [botId, before, limit, offRecord, only],
      );
      return rows.map(fromRow);
    },
    async linesForBot(botId, { limit = 2000 } = {}) {
      const { rows } = await pool.query(
        `SELECT id, CASE WHEN seat1_bot_id = $1 THEN seat1_line ELSE seat2_line END AS line
         FROM finished_games WHERE seat1_bot_id = $1 OR seat2_bot_id = $1
         ORDER BY ended_at DESC LIMIT $2`,
        [botId, limit],
      );
      const lines = [];
      for (const row of rows) {
        if (row.line?.feats && row.line.v >= 2) { lines.push(row.line); continue; }
        const record = await this.getById(row.id);
        const seat = record && botSeatOf(record, botId);
        if (!seat) continue;
        const line = lineForSeat(record, seat);
        lines.push(line);
        await pool.query(`UPDATE finished_games SET seat${seat}_line = $1 WHERE id = $2`, [line, row.id]).catch(() => {});
      }
      return lines;
    },
    // Any saved game by id (games/replays.js).
    async getById(id) {
      const { rows } = await pool.query('SELECT id, data FROM finished_games WHERE id = $1', [id]);
      return fromRow(rows[0]);
    },
    async getForUser(userId, id) {
      const { rows } = await pool.query(
        'SELECT id, data FROM finished_games WHERE id = $1 AND (seat1_user_id = $2 OR seat2_user_id = $2)',
        [id, userId],
      );
      return fromRow(rows[0]);
    },
  };
}

const dailyEntry = (userId, line) => ({
  userId, day: line.dailyDate, endedAt: line.endedAt, endReason: line.endReason,
  score: line.you.score, margin: line.you.score - line.them.score, cheese: !!line.you.cheese,
});

// Saving never gets in the way of a game: a failure is logged, not thrown.
export async function saveFinished(archive, record) {
  if (!archive || !hasAccount(record)) return;
  try {
    await archive.save(record);
    archive.onSaved?.(record); // the leaderboard (mini/leaderboard.js)
  } catch (err) {
    console.error(`[archive] couldn't save game ${record.id}:`, err.message);
  }
}

// --- What the player sees ---------------------------------------------------

const seatOf = (record, userId) => (record.seats[1]?.userId === userId ? 1 : record.seats[2]?.userId === userId ? 2 : null);

// One line of your game history: from your side.
export const summaryFor = (record, userId) => summaryForSeat(record, seatOf(record, userId));

export function summaryForSeat(record, me) {
  const opp = me === 1 ? 2 : 1;
  const final = record.state.final ?? {};
  const scores = { 1: final.player1Score, 2: final.player2Score };
  const winnerSeat = final.winner === 'player' ? 1 : final.winner === 'bot' ? 2 : null;
  const theirs = record.seats[opp] ?? {};
  return {
    id: record.id,
    source: record.source,
    mode: record.mode,
    lexicon: record.lexicon,
    dailyDate: record.dailyDate ?? null,
    endedAt: record.endedAt,
    endReason: record.state.endReason,
    opponent: {
      name: theirs.guest ? GUEST_NAME : theirs.name,
      kind: theirs.botId ? 'bot' : theirs.guest ? 'guest' : 'player',
      botId: theirs.botId ?? null,
      // A signed-in opponent's account id. Never sent to the browser:
      // withCurrentNames (auth/mount.js) swaps it for their username as it
      // is now, so a rename doesn't break links to their profile.
      userId: !theirs.botId && !theirs.guest ? theirs.userId ?? null : null,
    },
    // cheese: used help during the game (games/cheese.js).
    you: { score: scores[me], cheese: !!record.state.cheese?.[me] },
    them: { score: scores[opp], cheese: !!record.state.cheese?.[opp] },
    result: winnerSeat == null ? 'draw' : winnerSeat === me ? 'win' : 'loss',
    // Rematches share the first game's id here (games/series.js); the
    // first game itself has none - its own id is the series id.
    series: record.state.series?.id ?? null,
    seriesGame: record.state.series?.game ?? null,
    moves: record.state.history.length,
    bingos: record.state.history.filter(h => h.player === me && h.isBingo).length,
    settings: record.settings ?? null,
    // Off the record: not in profile stats (profile.js), listed apart.
    offRecord: !!record.state.offRecord,
    // Wally coached you through it (games/coach.js). Counts in every stat.
    coached: !!record.state.coach?.on,
  };
}

// A summary plus what profile stats need: your best single play and the
// biggest deficit you came back from to win.
export const lineFor = (record, userId) => lineForSeat(record, seatOf(record, userId));

export function lineForSeat(record, me) {
  const summary = summaryForSeat(record, me);
  let bestPlay = null;
  let worst = 0;
  const totals = { 1: 0, 2: 0 };
  // The board as the game went: games saved before plays recorded their
  // main word (history mainWord) work it out from this.
  const board = Array.from({ length: 15 }, () => Array(15).fill(null));
  for (const h of record.state.history) {
    for (const t of h.type === 'play' ? (h.placed ?? []) : []) if (board[t.row]) board[t.row][t.col] = t.letter;
    if (h.player === me && h.type === 'play' && !h.stepIn && (!bestPlay || h.score > bestPlay.score)) {
      bestPlay = { score: h.score, word: h.mainWord || getMainWord(h.placed, board) || (h.words?.[0] ?? ''), isBingo: !!h.isBingo };
    }
    if (typeof h.total === 'number') totals[h.player] = h.total;
    worst = Math.max(worst, totals[me === 1 ? 2 : 1] - totals[me]);
  }
  // feats/drawback: for unlocks (auth/unlocks.js), worked out once here.
  const drawback = record.state.drawbacks?.ids?.[me] ?? null;
  // v 2: bestPlay.word is the main word (older lines are worked out again).
  return { ...summary, bestPlay, comeback: summary.result === 'win' ? worst : 0, drawback, feats: featsForSeat(record, me), v: 2 };
}

// The whole game for replay, from your side (everything is revealed: the
// game is over).
export function detailFor(record, userId) {
  const me = seatOf(record, userId);
  return {
    ...summaryFor(record, userId),
    you: { ...summaryFor(record, userId).you, name: record.seats[me]?.name },
    // Which seat that player had: the snapshot's overtime/timeout fields
    // are by seat.
    seat: me,
    state: toClientSnapshot(record.id, 0, record.state, { seat: me }),
  };
}
