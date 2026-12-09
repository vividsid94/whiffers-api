// GET /replays/:id - any finished Whiffers game, for the Viewer
// (whiffers/src/pages/Viewer.jsx, /viewer/<id>). Public: the id is an
// unguessable UUID, and the game is over, so nothing is hidden any more
// (the same as a profile's game links).
//
// A game keeps one id from start to finish, so this looks in three places:
//   1. saved games (finished_games) - kept for good, when a player was
//      signed in;
//   2. bot games (games), kept 30 days after they end - covers guests;
//   3. friend games (mp_games), likewise kept 30 days.
// The answer is always from seat 1's side: the Viewer shows both players.

import { toClientSnapshot } from './view.js';
import { GUEST_NAME } from './archive.js';
import { OPPONENTS } from '../rules/opponents.js';

export const REPLAY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const botName = (id) => OPPONENTS.find((o) => o.id === id)?.name ?? 'Wally';

// A games row (a bot game) in the same shape as a saved record.
export function recordFromBotRow(row) {
  return {
    id: row.id,
    source: 'bot',
    mode: row.state.mode,
    lexicon: row.state.lexicon,
    dailyDate: row.state.dailyDate ?? null,
    seats: {
      1: { userId: row.user_id ?? null, name: row.user_name || GUEST_NAME, botId: null },
      2: { userId: null, name: botName(row.state.opponentId), botId: row.state.opponentId },
    },
    state: row.state,
  };
}

// A friend game in the same shape. Guests show as "Guest", never the name
// they typed (as in saved games).
export function recordFromMpGame(game) {
  const seat = (s) => ({ userId: s?.userId ?? null, name: !s || s.guest ? GUEST_NAME : s.name, botId: null });
  return {
    id: game.id,
    source: 'mp',
    mode: game.settings?.mode === 'drawbacks' ? 'drawbacks' : 'classic',
    lexicon: game.settings?.lexicon,
    dailyDate: null,
    seats: { 1: seat(game.seats?.[1]), 2: seat(game.seats?.[2]) },
    state: game.state,
  };
}

export function replayFrom(record) {
  return {
    id: record.id,
    source: record.source,
    mode: record.mode,
    lexicon: record.lexicon ?? null,
    dailyDate: record.dailyDate ?? null,
    player1Name: record.seats[1]?.name ?? GUEST_NAME,
    player2Name: record.seats[2]?.name ?? GUEST_NAME,
    opponentIsBot: !!record.seats[2]?.botId,
    state: toClientSnapshot(record.id, 0, record.state, { seat: 1 }),
  };
}

// Finds a finished game by id. Each getter returns null when it has
// nothing; a game that's still going is never returned.
export async function findReplay(id, { getArchived, getBotGame, getMpGame }) {
  if (!REPLAY_ID.test(id)) return null;
  const saved = await getArchived(id);
  if (saved?.state?.ended) return replayFrom(saved);
  const row = await getBotGame(id);
  if (row && row.status === 'ended' && row.state?.ended) return replayFrom(recordFromBotRow(row));
  const mp = await getMpGame(id);
  if (mp && mp.status === 'ended' && mp.state?.ended) return replayFrom(recordFromMpGame(mp));
  return null;
}

export function replayRoute(sources) {
  return async (req, res) => {
    try {
      const replay = await findReplay(req.params.id, sources);
      if (!replay) return res.status(404).json({ error: 'game_not_found' });
      res.json({ replay });
    } catch (err) {
      console.error('GET /replays/:id failed:', err.message);
      res.status(500).json({ error: 'Could not load that game' });
    }
  };
}
