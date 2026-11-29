// Games against a bot that a signed-in player walked away from. The clock
// in those games runs in the browser, so once the tab is closed nothing ends
// them - and an unfinished game is never saved to the profile, which would
// let someone dodge a loss just by leaving. So:
//   - the browser resigns the old game when you start another mid-game
//     (reason 'abandoned', games/routes.js /resign), and
//   - this sweep finishes any game a signed-in player hasn't touched for
//     IDLE_MINUTES - longer than any clock could last while the tab was open
//     (a 20-minute clock plus overtime), so a game still being played is
//     never caught.
// Either way the game ends as 'abandoned' ("Left the game" on the profile):
// a loss for the player, like resigning.

import { applyResign } from './engine.js';
import { saveGame, findIdleGames } from './repo.js';
import { saveFinished } from './archive.js';
import { OPPONENTS } from '../rules/opponents.js';

export const IDLE_MINUTES = 60;

// The game ended because the player left: their resignation, recorded as such.
export function endAsAbandoned(state) {
  return { ...applyResign(state, 1), endReason: 'abandoned' };
}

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

// Finishes every idle game a signed-in player left behind. Returns how many.
export async function finishAbandonedGames(pool, archive, { idleMinutes = IDLE_MINUTES } = {}) {
  let finished = 0;
  for (const row of await findIdleGames(pool, idleMinutes)) {
    if (row.state?.ended) continue;
    const ended = endAsAbandoned(row.state);
    // Compare-and-swap: a move landing at the same moment wins.
    if ((await saveGame(pool, row.id, row.version, ended)) === null) continue;
    archiveBotGame(archive, row, ended);
    finished++;
  }
  return finished;
}
