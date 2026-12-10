// Live updates for multiplayer games over WebSocket (MULTIPLAYER_PLAN.md).
// Moves still go through HTTP (retry-safe); the socket only tells each
// player "here is the game now" and whether their opponent is connected.
//
// Protocol (JSON messages):
//   client -> { type: 'watch', gameId, token }      (token optional if signed in)
//   server -> { type: 'game', game, opponentOnline, claimInMs } (the seat's whole view)
//   server -> { type: 'presence', opponentOnline, claimInMs }
// claimInMs: how long until you may claim the win because your opponent
// left (game.js claimableAt); null while that can't happen.
//   server -> { type: 'error', error }               then closes
//
// The lobby (direct challenges, challenges.js): a signed-in player's every
// open Whiffers tab keeps one socket, so the server knows who's online.
//   client -> { type: 'lobby' }                      (session required)
//   (older tabs also send { type: 'busy' }; ignored)
//   server -> { type: 'lobby' }                      you're in
//   server -> challenge messages (challenges.js)
//   server -> { type: 'people' }                     someone in your people
//                                                    list came online or left:
//                                                    fetch GET /mp/people again
//
// One API instance, so who's watching what is kept in memory.

import { WebSocketServer } from 'ws';
import { fromNodeHeaders } from 'better-auth/node';
import { seatFor, seatView, claimableAt } from './game.js';

export const SOCKET_PATH = '/mp/socket';
const HELLO_TIMEOUT_MS = 10_000;
const PING_MS = 25_000;

// onStatusChange(userId): called when a signed-in player's first tab joins
// the lobby or their last one leaves (routes.js tells their people).
export function createHub({ store, auth, isAllowedOrigin, now = Date.now, onStatusChange = () => {} }) {
  const watchers = new Map(); // gameId -> Set<{ ws, seat }>
  const lobby = new Map(); // userId -> Set<{ ws, busy }>
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  // `${gameId}:${seat}` -> when that seat's last connection to the game
  // dropped. A seat we've never seen connect since this server started counts
  // as gone since the start (a restart can only make claiming wait longer).
  const leftAt = new Map();
  const startedAt = now();

  const isOnline = (gameId, seat) => [...(watchers.get(gameId) ?? [])].some(w => w.seat === seat && w.ws.readyState === 1);
  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

  // When a seat's player left this game, or null if they're connected.
  const awaySince = (gameId, seat) => (isOnline(gameId, seat) ? null : leftAt.get(`${gameId}:${seat}`) ?? startedAt);

  // What a seat is told about its opponent being here.
  function presenceFor(game, seat) {
    const opp = seat === 1 ? 2 : 1;
    const at = game ? claimableAt(game, seat, awaySince(game.id, opp)) : null;
    return { opponentOnline: isOnline(game?.id, opp), claimInMs: at == null ? null : Math.max(0, at - now()) };
  }

  async function presence(gameId) {
    const game = await store.get(gameId).catch(() => null);
    for (const w of watchers.get(gameId) ?? []) send(w.ws, { type: 'presence', ...presenceFor(game, w.seat) });
  }

  // A signed-in player: 'online' (a tab open) or 'offline'. Being in a game
  // doesn't matter any more - the 3-game cap (games/slots.js) decides who can
  // start another. Older tabs may still send 'busy'; it's ignored.
  function userStatus(userId) {
    const conns = [...(lobby.get(userId) ?? [])].filter((c) => c.ws.readyState === 1);
    return conns.length ? 'online' : 'offline';
  }
  function sendToUser(userId, msg) {
    for (const c of lobby.get(userId) ?? []) send(c.ws, msg);
  }

  // Pushes each watching seat its own view of `game`.
  function broadcast(game) {
    for (const w of watchers.get(game.id) ?? []) {
      send(w.ws, { type: 'game', game: seatView(game, w.seat, now()), ...presenceFor(game, w.seat) });
    }
  }

  async function userIdFrom(req) {
    if (!auth) return null;
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      return session?.user?.id ?? null;
    } catch {
      return null;
    }
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    let watching = null;
    let inLobby = null; // { ws, busy, userId }
    const hello = setTimeout(() => { if (!watching && !inLobby) ws.close(4000, 'no watch'); }, HELLO_TIMEOUT_MS);

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return ws.close(4001, 'bad message'); }
      if (inLobby) {
        if (msg?.type === 'busy') inLobby.busy = msg.busy === true;
        return;
      }
      if (msg?.type === 'lobby' && !watching) {
        const userId = await userIdFrom(req);
        if (!userId) { send(ws, { type: 'error', error: 'sign_in_required' }); return ws.close(4003, 'sign in'); }
        clearTimeout(hello);
        inLobby = { ws, busy: msg.busy === true, userId };
        const wasOffline = userStatus(userId) === 'offline';
        if (!lobby.has(userId)) lobby.set(userId, new Set());
        lobby.get(userId).add(inLobby);
        send(ws, { type: 'lobby' });
        if (wasOffline) onStatusChange(userId);
        return;
      }
      if (watching) return; // one game per socket
      if (msg?.type !== 'watch' || typeof msg.gameId !== 'string') return ws.close(4001, 'bad message');
      try {
        const game = await store.get(msg.gameId);
        const seat = game && seatFor(game, { token: typeof msg.token === 'string' ? msg.token : null, userId: await userIdFrom(req) });
        if (!seat) {
          send(ws, { type: 'error', error: 'game_not_found' });
          return ws.close(4004, 'not found');
        }
        clearTimeout(hello);
        watching = { ws, seat, gameId: game.id };
        if (!watchers.has(game.id)) watchers.set(game.id, new Set());
        watchers.get(game.id).add(watching);
        leftAt.delete(`${game.id}:${seat}`);
        send(ws, { type: 'game', game: seatView(game, seat, now()), ...presenceFor(game, seat) });
        presence(game.id);
      } catch (err) {
        console.error('[mp socket] watch failed:', err.message);
        ws.close(1011, 'error');
      }
    });

    ws.on('close', () => {
      clearTimeout(hello);
      if (inLobby) {
        const set = lobby.get(inLobby.userId);
        set?.delete(inLobby);
        if (set && set.size === 0) lobby.delete(inLobby.userId);
        if (userStatus(inLobby.userId) === 'offline') onStatusChange(inLobby.userId);
        return;
      }
      if (!watching) return;
      const set = watchers.get(watching.gameId);
      set?.delete(watching);
      if (!isOnline(watching.gameId, watching.seat)) leftAt.set(`${watching.gameId}:${watching.seat}`, now());
      if (set && set.size === 0) watchers.delete(watching.gameId);
      else presence(watching.gameId);
    });
  });

  // Dead connections (phone asleep, network gone) are dropped, which shows
  // the opponent as disconnected.
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, PING_MS);
  pinger.unref();

  function attach(server) {
    server.on('upgrade', (req, socket, head) => {
      const { pathname } = new URL(req.url, 'http://x');
      if (pathname !== SOCKET_PATH) return; // not ours
      if (!isAllowedOrigin(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
  }

  function close() {
    clearInterval(pinger);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }

  return { attach, broadcast, isOnline, awaySince, presenceFor, userStatus, sendToUser, close };
}
