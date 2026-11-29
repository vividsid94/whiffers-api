// Friends (design/__friends.html in the frontend repo): mutual, by request.
// Friends see each other online and can challenge each other without
// having played first (mp/challenges.js).
//
// One row per pair of players, stored with the smaller user id as userA so a
// pair can only ever have one row. A request is a 'pending' row naming who
// asked; accepting turns it 'accepted'. Declining marks it 'declined': the
// asker still sees it as "sent" (they're never told no) until they cancel
// it or it lapses, and the other player no longer sees it. Cancelling and
// unfriending delete the row. None of these is announced.
//
// Declared as a Better Auth plugin schema (like userData.js), so the same
// boot-time migration creates the table in Postgres and in local PGlite.

export const friendsPlugin = () => ({
  id: 'whiffers-friends',
  schema: {
    friendship: {
      fields: {
        userA: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
        userB: { type: 'string', required: true, references: { model: 'user', field: 'id', onDelete: 'cascade' } },
        requesterId: { type: 'string', required: true },
        status: { type: 'string', required: true }, // 'pending' | 'declined' | 'accepted'
        createdAt: { type: 'date', required: true },
        acceptedAt: { type: 'date', required: false },
      },
    },
  },
});

// A request nobody answers lapses after this long.
export const REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Most requests one player can have waiting at once.
export const MAX_PENDING_OUT = 20;

const pair = (a, b) => (a < b ? [a, b] : [b, a]);
const time = (d) => (d ? new Date(d).getTime() : null);
const lapsed = (row, now) => row.status !== 'accepted' && time(row.createdAt) + REQUEST_TTL_MS < now;

async function adapterOf(auth) { return (await auth.$context).adapter; }

// The row for two players, or null (lapsed requests count as none).
export async function friendshipOf(auth, a, b, now = Date.now()) {
  const [userA, userB] = pair(a, b);
  const adapter = await adapterOf(auth);
  const row = await adapter.findOne({ model: 'friendship', where: [{ field: 'userA', value: userA }, { field: 'userB', value: userB }] });
  if (!row) return null;
  if (lapsed(row, now)) { await removeFriendship(auth, a, b); return null; }
  return row;
}

// How `other` relates to `me`: 'friends' | 'sent' (I asked) | 'received' (they asked) | 'none'.
export function relation(row, me) {
  if (!row) return 'none';
  if (row.status === 'accepted') return 'friends';
  if (row.requesterId === me) return 'sent';
  return row.status === 'declined' ? 'none' : 'received';
}

// Every row involving a player, as { otherId, relation, since/at }.
export async function friendshipsFor(auth, userId, now = Date.now()) {
  const adapter = await adapterOf(auth);
  const rows = [
    ...await adapter.findMany({ model: 'friendship', where: [{ field: 'userA', value: userId }], limit: 1000 }),
    ...await adapter.findMany({ model: 'friendship', where: [{ field: 'userB', value: userId }], limit: 1000 }),
  ];
  const out = [];
  for (const row of rows) {
    const otherId = row.userA === userId ? row.userB : row.userA;
    if (lapsed(row, now)) { await removeFriendship(auth, userId, otherId); continue; }
    out.push({ otherId, relation: relation(row, userId), at: time(row.status === 'accepted' ? row.acceptedAt ?? row.createdAt : row.createdAt) });
  }
  return out;
}

// Asks to be friends. If they'd already asked you, this accepts instead.
// Returns the new relation: 'sent' | 'friends'.
export async function requestFriend(auth, fromId, toId, now = Date.now()) {
  const row = await friendshipOf(auth, fromId, toId, now);
  const current = relation(row, fromId);
  if (current === 'friends' || current === 'sent') return current;
  if (current === 'received') return acceptFriend(auth, fromId, toId, now);
  // They asked once and you said no; now you're asking: that's a yes.
  if (row?.status === 'declined') return markAccepted(auth, fromId, toId, now);
  const pendingOut = (await friendshipsFor(auth, fromId, now)).filter((f) => f.relation === 'sent').length;
  if (pendingOut >= MAX_PENDING_OUT) {
    const err = new Error('too_many_requests');
    err.code = 'too_many_requests';
    throw err;
  }
  const [userA, userB] = pair(fromId, toId);
  const adapter = await adapterOf(auth);
  await adapter.create({ model: 'friendship', data: { userA, userB, requesterId: fromId, status: 'pending', createdAt: new Date(now), acceptedAt: null } });
  return 'sent';
}

// Accepts the other player's request. Returns 'friends', or the relation
// unchanged if there was no request from them to accept.
export async function acceptFriend(auth, me, them, now = Date.now()) {
  const row = await friendshipOf(auth, me, them, now);
  const current = relation(row, me);
  if (current !== 'received') return current;
  return markAccepted(auth, me, them, now);
}

async function setStatus(auth, a, b, update) {
  const [userA, userB] = pair(a, b);
  const adapter = await adapterOf(auth);
  await adapter.update({ model: 'friendship', where: [{ field: 'userA', value: userA }, { field: 'userB', value: userB }], update });
}

async function markAccepted(auth, a, b, now) {
  await setStatus(auth, a, b, { status: 'accepted', acceptedAt: new Date(now) });
  return 'friends';
}

// Turns down the other player's request. They keep seeing it as sent.
export async function declineFriend(auth, me, them, now = Date.now()) {
  const row = await friendshipOf(auth, me, them, now);
  if (relation(row, me) === 'received') await setStatus(auth, me, them, { status: 'declined' });
}

// Cancel or unfriend: the row goes, whatever it was.
export async function removeFriendship(auth, a, b) {
  const [userA, userB] = pair(a, b);
  const adapter = await adapterOf(auth);
  await adapter.delete({ model: 'friendship', where: [{ field: 'userA', value: userA }, { field: 'userB', value: userB }] });
}
