// A stand-in for pg.Pool that understands exactly the queries games/repo.js
// sends, keeping rows in memory - lets the route tests run the real HTTP
// stack without a database. JSON is round-tripped like JSONB would be.

const jsonClone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

export function createFakePool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO games')) {
        const [id, tokenHash, mode, lexicon, opponentId, dailyDate, engineVersion, state, userId = null, userName = null] = params;
        rows.set(id, {
          id, token_hash: tokenHash, mode, lexicon, opponent_id: opponentId, daily_date: dailyDate,
          engine_version: engineVersion, state: jsonClone(state), version: 0, status: 'active',
          last_client_move_id: null, last_response: null, user_id: userId, user_name: userName,
          updated_at: Date.now(),
        });
        return { rows: [], rowCount: 1 };
      }
      // getGameForReplay (games/repo.js).
      if (s.startsWith('SELECT id, state, status, user_id, user_name FROM games WHERE id')) {
        const row = rows.get(params[0]);
        return { rows: row ? [{ id: row.id, state: jsonClone(row.state), status: row.status, user_id: row.user_id, user_name: row.user_name }] : [] };
      }
      // findLiveGames / loadLiveGame (games/repo.js).
      if (s.startsWith('SELECT id, state, version, user_id, user_name, mode, opponent_id, updated_at FROM games')) {
        const copy = (r) => ({ ...r, state: jsonClone(r.state), updated_at: new Date(r.updated_at) });
        if (s.includes('WHERE id = $1')) return { rows: [rows.get(params[0])].filter(Boolean).map(copy) };
        const [since, limit] = params;
        return {
          rows: [...rows.values()]
            .filter((r) => r.status === 'active' && r.updated_at >= since.getTime() && r.user_id && r.mode !== 'daily' && r.state?.clock)
            .sort((a, b) => b.updated_at - a.updated_at).slice(0, limit).map(copy),
        };
      }
      if (s.startsWith('SELECT id, token_hash, state, version')) {
        const row = rows.get(params[0]);
        return { rows: row ? [{ ...row, state: jsonClone(row.state), last_response: jsonClone(row.last_response) }] : [] };
      }
      if (s.startsWith('UPDATE games SET state = $3')) {
        const [id, expected, state, status, , , , clientMoveId, response] = params;
        const row = rows.get(id);
        if (!row || row.version !== expected) return { rows: [], rowCount: 0 };
        row.state = jsonClone(state);
        // Like the real UPDATE: a cheese mark already stored is kept.
        if (row.cheeseKept) row.state.cheese = { ...row.cheeseKept, ...(row.state.cheese ?? {}) };
        row.version += 1;
        row.status = status;
        row.updated_at = Date.now();
        if (clientMoveId != null) row.last_client_move_id = clientMoveId;
        if (response != null) row.last_response = jsonClone(response);
        return { rows: [{ version: row.version }], rowCount: 1 };
      }
      if (s.startsWith('UPDATE games SET last_client_move_id')) {
        const [id, version, clientMoveId, response] = params;
        const row = rows.get(id);
        if (row && row.version === version) {
          row.last_client_move_id = clientMoveId;
          row.last_response = jsonClone(response);
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('UPDATE games SET state = jsonb_set(state')) {
        const row = rows.get(params[0]);
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
        row.state = { ...row.state, cheese: { ...(row.state.cheese ?? {}), 1: true } };
        row.cheeseKept = row.state.cheese;
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith("SELECT id, state, version, user_id, user_name FROM games WHERE status = 'active' AND user_id = $1 AND mode = 'daily'")) {
        const [userId, dailyDate] = params;
        const row = [...rows.values()].find((r) => r.status === 'active' && r.user_id === userId && r.mode === 'daily' && r.daily_date === dailyDate);
        return { rows: row ? [{ ...row, state: jsonClone(row.state) }] : [] };
      }
      if (s.startsWith('SELECT id, state, version, user_id, user_name, mode, opponent_id FROM games')) {
        const [userId] = params;
        const mine = [...rows.values()]
          .filter((r) => r.status === 'active' && r.user_id === userId && (r.mode === 'daily') === s.includes("mode = 'daily'") && r.state?.clock)
          .map((r) => ({ id: r.id, state: jsonClone(r.state), version: r.version, user_id: r.user_id, user_name: r.user_name, mode: r.mode, opponent_id: r.opponent_id }));
        return { rows: mine };
      }
      if (s.startsWith("SELECT id, state, version, user_id, user_name FROM games WHERE status = 'active' AND state ? 'clock' AND (state->>'currentPlayer') = '2'")) {
        const [seconds, limit] = params;
        const cutoff = Date.now() - seconds * 1000;
        const overdue = [...rows.values()]
          .filter((r) => r.status === 'active' && r.state?.clock && r.state.currentPlayer === 2 && r.updated_at < cutoff)
          .sort((a, b) => a.updated_at - b.updated_at)
          .slice(0, limit)
          .map((r) => ({ id: r.id, state: jsonClone(r.state), version: r.version, user_id: r.user_id, user_name: r.user_name }));
        return { rows: overdue };
      }
      if (s.startsWith("SELECT id, state, version, user_id, user_name FROM games WHERE status = 'active' AND state ? 'clock'")) {
        const [limit] = params;
        const clocked = [...rows.values()]
          .filter((r) => r.status === 'active' && r.state?.clock && r.state.currentPlayer === 1)
          .sort((a, b) => a.updated_at - b.updated_at)
          .slice(0, limit)
          .map((r) => ({ id: r.id, state: jsonClone(r.state), version: r.version, user_id: r.user_id, user_name: r.user_name }));
        return { rows: clocked };
      }
      throw new Error(`fakePool: unexpected query: ${s.slice(0, 60)}`);
    },
  };
}
