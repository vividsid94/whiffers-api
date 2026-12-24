// Games against a bot that nobody's playing any more. Your clock is kept by
// the server (games/botClock.js), so a game you walk away from simply runs
// out of time: finishTimedOutGames ends those as timeouts (saved to your
// profile if you're signed in), and playOverdueBotTurns answers a move left
// waiting for Wally's reply so your clock starts again. (The old 60-minute
// idle rule, for games from before the server clock, is gone.)

import { assertTileConservation } from './engine.js';
import { saveGame, findClockedGames, findOverdueBotTurns } from './repo.js';
import { isOutOfTime, endOnTime, settleClock } from './botClock.js';
import { botReply } from './botReply.js';
import { saveFinished } from './archive.js';
import { isCoachThinking, addLateVerdicts } from './coach.js';
import { OPPONENTS } from '../rules/opponents.js';

// A just-finished bot game with a signed-in player, saved to their account.
// row: { id, user_id, user_name }.
export function archiveBotGame(archive, row, state) {
  if (!archive || !row.user_id || !state.ended) return;
  const botName = OPPONENTS.find((o) => o.id === state.opponentId)?.name ?? 'Wally';
  saveFinished(archive, {
    id: row.id,
    source: 'bot',
    mode: state.mode,
    lexicon: state.lexicon,
    dailyDate: state.dailyDate ?? null,
    seats: {
      1: { userId: row.user_id, name: row.user_name, guest: false, botId: null },
      2: { userId: null, name: botName, guest: false, botId: state.opponentId },
    },
    settings: null,
    state,
    endedAt: Date.now(),
  });
}

// Ends every game whose player has run out of time (past any overtime) as a
// timeout. Returns how many.
export async function finishTimedOutGames(pool, archive, now = Date.now()) {
  let finished = 0;
  for (const row of await findClockedGames(pool)) {
    if (isCoachThinking(row.id) || !isOutOfTime(row.state, now)) continue;
    const ended = addLateVerdicts(row.id, endOnTime(row.state, now));
    // Compare-and-swap: a move landing at the same moment wins.
    if ((await saveGame(pool, row.id, row.version, ended)) === null) continue;
    archiveBotGame(archive, row, ended);
    finished++;
  }
  return finished;
}

// Wally replies to games where it's been his turn for a while because
// nobody asked (you moved, then closed the tab) - otherwise your clock would
// never start again and the game could never end. Your clock starts when his
// move is saved, as usual. Returns how many he played.
export const OVERDUE_BOT_SECONDS = 30;
export async function playOverdueBotTurns(pool, archive, { seconds = OVERDUE_BOT_SECONDS } = {}) {
  let played = 0;
  for (const row of await findOverdueBotTurns(pool, seconds)) {
    if (row.state.ended || row.state.currentPlayer !== 2) continue;
    let final;
    try {
      final = await botReply(row.state);
      assertTileConservation(final);
    } catch (err) {
      console.error(`Game ${row.id}: overdue bot turn failed -`, err.message);
      continue; // tried again next sweep
    }
    final = addLateVerdicts(row.id, settleClock(row.state, final, Date.now()));
    // Compare-and-swap: the browser's own /bot-turn landing first wins.
    if ((await saveGame(pool, row.id, row.version, final)) === null) continue;
    archiveBotGame(archive, row, final);
    played++;
  }
  return played;
}

