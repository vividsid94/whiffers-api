// A local server for testing the frontend against this repo's code without
// Postgres: the real /games routes and engine on an in-memory database
// (test/fakePool.js) and the real Go move generator (GO_SERVICE_URL), plus
// multiplayer (mp/, in memory), and accounts (auth/) on PGlite - Postgres running inside this process, saved
// to .local/pglite so accounts survive restarts.
//
//   node scripts/dev-games-server.mjs        (listens on :4000)
//   then in the frontend: VITE_GAME_API_URL=http://localhost:4000 npm run dev
//
// Games live only as long as this process. Daily games use a throwaway
// secret. Without RESEND_API_KEY, sign-in links are printed here instead of
// emailed; Google sign-in only works with GOOGLE_CLIENT_ID/SECRET set.

import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { fileURLToPath } from 'url';
import { mkdirSync } from 'fs';

process.env.DAILY_SECRET ||= 'local-dev-secret-0123456789abcdef';
process.env.BETTER_AUTH_SECRET ||= 'local-dev-auth-secret-0123456789abcdef';
const { createGamesRouter } = await import('../games/routes.js');
const { createFakePool } = await import('../test/fakePool.js');
const { createAuth } = await import('../auth/auth.js');
const { mountAuth, ensureAuthSchema } = await import('../auth/mount.js');
const { createMultiplayer } = await import('../mp/routes.js');
const { createMemoryStore } = await import('../mp/store.js');
const { isAllowedOrigin } = await import('../games/routes.js');
const { createMemoryArchive } = await import('../games/archive.js');

const dataDir = fileURLToPath(new URL('../.local/pglite', import.meta.url));
mkdirSync(dataDir, { recursive: true });
const pglite = new PGlite(dataDir);
export const auth = createAuth({ database: { dialect: new PGliteDialect(pglite), type: 'postgres' } });
await ensureAuthSchema(auth);

const PORT = Number(process.env.PORT) || 4000;
const app = express();
// Saved games in memory: kept as long as this process.
const archive = createMemoryArchive();
const { ensureMiniSchema, countedMinis } = await import('../mini/repo.js');
mountAuth(app, auth, process.env, { archive, minis: (userId) => countedMinis(pglite, userId) });
// Whiffers+ payments, when the PADDLE_ variables are set (billing/).
const { mountBilling } = await import('../billing/routes.js');
const { ensureBillingSchema } = await import('../billing/subscriptions.js');
await ensureBillingSchema(pglite);
mountBilling(app, { db: pglite, auth });
const gamesPool = createFakePool();
const mpStore = createMemoryStore();
const { createSlots } = await import('../games/slots.js');
const slots = createSlots({ gamesPool, mpStore });
app.use('/games', createGamesRouter(gamesPool, { auth, archive, slots }));
// Daily Starter (mini/), saved in PGlite with the accounts.
const { createMiniRouter } = await import('../mini/routes.js');
await ensureMiniSchema(pglite);
app.use('/mini', createMiniRouter(pglite, { auth, archive }));
const { createEngineRouter } = await import('../engine/routes.js');
app.use('/engine', createEngineRouter({ auth }));
const { createFilmRouter } = await import('../film/routes.js');
app.use('/film', createFilmRouter({ auth, archive }));
// Word Lookup definitions straight from defs/data's JSON files (no Postgres).
const { createDefsRouter, createFileDefs } = await import('../defs/defs.js');
const defsDir = fileURLToPath(new URL('../defs/data', import.meta.url));
app.use('/defs', (await import('cors')).default(), createDefsRouter({ lookup: createFileDefs(defsDir) }));
// Games end when your clock runs out (games/botClock.js), as on the real server.
const { finishTimedOutGames, playOverdueBotTurns } = await import('../games/abandoned.js');
setInterval(() => {
  finishTimedOutGames(gamesPool, archive).then((n) => { if (n) console.log('ended ' + n + ' games on time'); });
  playOverdueBotTurns(gamesPool, archive).then((n) => { if (n) console.log('Wally answered ' + n + ' waiting games'); });
}, 15 * 1000).unref();
// Multiplayer (mp/) on an in-memory store: games last as long as this process.
const multiplayer = createMultiplayer({ store: mpStore, auth, isAllowedOrigin, archive, slots });
app.use('/mp', multiplayer.router);
// Watching live games (games/watch.js).
const { createWatch } = await import('../games/watch.js');
app.use('/watch', createWatch({ pool: gamesPool, mpStore, auth, notify: multiplayer.hub.sendToUser }).router);
// Any finished game by id, for the Viewer (games/replays.js).
const { default: cors } = await import('cors');
const { replayRoute } = await import('../games/replays.js');
const { getGameForReplay } = await import('../games/repo.js');
app.get('/replays/:id', cors(), replayRoute({
  getArchived: (id) => archive.getById(id),
  getBotGame: (id) => getGameForReplay(gamesPool, id),
  getMpGame: (id) => mpStore.get(id),
}));
const server = app.listen(PORT, () => console.log(`local games + accounts + multiplayer server on :${PORT}`));
multiplayer.attachSockets(server);
