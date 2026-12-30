// Paid Whiffers+ subscriptions: what Paddle has told us about each one, and
// how that sets a player's plan (auth/plan.js). Notifications can arrive
// twice, late or out of order, so every step here can safely be repeated and
// older news never overwrites newer.

const DAY = 24 * 60 * 60 * 1000;
// A renewal's notification lands a little after the old period ends.
const RENEWAL_GRACE_MS = 3 * DAY;
// A card that failed: Paddle keeps retrying it; Whiffers+ stays on this long.
const PAST_DUE_GRACE_MS = 7 * DAY;

export async function ensureBillingSchema(db) {
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS paddle_subscriptions (
      id                     TEXT PRIMARY KEY,
      environment            TEXT NOT NULL,
      user_id                TEXT,
      customer_id            TEXT,
      status                 TEXT,
      billing_interval       TEXT,
      period_end             TIMESTAMPTZ,
      cancel_at              TIMESTAMPTZ,
      past_due_since         TIMESTAMPTZ,
      occurred_at            TIMESTAMPTZ,
      last_transaction_id    TEXT,
      last_transaction_total BIGINT,
      last_transaction_at    TIMESTAMPTZ,
      refunded_through       TIMESTAMPTZ
    )`,
    'CREATE INDEX IF NOT EXISTS idx_paddle_subscriptions_user ON paddle_subscriptions(user_id)',
    // What arrived and when, for tracing problems. Ids only: the full
    // notification can be looked up at Paddle.
    `CREATE TABLE IF NOT EXISTS paddle_events (
      event_id        TEXT PRIMARY KEY,
      event_type      TEXT NOT NULL,
      occurred_at     TIMESTAMPTZ,
      object_id       TEXT,
      subscription_id TEXT,
      status          TEXT,
      received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  ]) await db.query(sql);
}

const ms = (v) => (v == null ? null : new Date(v).getTime());

// When a subscription's Whiffers+ runs out (ms), or 0 for none.
export function paidUntil(sub) {
  const end = ms(sub.period_end);
  if (end != null && sub.refunded_through != null && end <= ms(sub.refunded_through)) return 0;
  if (sub.status === 'active' || sub.status === 'trialing') {
    if (end == null) return 0;
    return sub.cancel_at != null ? ms(sub.cancel_at) : end + RENEWAL_GRACE_MS;
  }
  if (sub.status === 'past_due') return ms(sub.past_due_since) + PAST_DUE_GRACE_MS;
  return 0; // canceled, paused, or not heard about yet
}

// environment: 'sandbox' or 'production' - test subscriptions stop counting
// once real payments are on.
const subscriptionsFor = async (db, environment, userId) =>
  (await db.query('SELECT * FROM paddle_subscriptions WHERE user_id = $1 AND environment = $2', [userId, environment])).rows;

// The one to show and manage: the one that runs longest.
export async function currentSubscription(db, environment, userId, now = Date.now()) {
  const subs = (await subscriptionsFor(db, environment, userId)).filter((s) => paidUntil(s) > now);
  return subs.sort((a, b) => paidUntil(b) - paidUntil(a))[0] ?? null;
}

// Sets the player's plan from their subscriptions. Whiffers+ given for good
// (scripts/plus.mjs, no end date) is never touched; a gift with an end date
// is replaced by what they've paid for.
async function syncPlan(db, auth, config, userId, now) {
  const ctx = await auth.$context;
  const user = await ctx.adapter.findOne({ model: 'user', where: [{ field: 'id', value: userId }] });
  if (!user) { console.error(`[paddle] no account ${userId} - its subscription needs a look`); return; }
  if (!config.allows(user)) { console.warn(`[paddle] ${userId} isn't a sandbox tester - ignored`); return; }
  if (user.plan === 'plus' && user.planUntil == null) return;
  const until = Math.max(0, ...(await subscriptionsFor(db, config.environment, userId)).map(paidUntil));
  await ctx.internalAdapter.updateUser(userId, until > now
    ? { plan: 'plus', planUntil: new Date(until) }
    : { plan: 'free', planUntil: null });
}

const userIdIn = (data) => (typeof data.custom_data?.userId === 'string' ? data.custom_data.userId : null);

async function saveSubscription(db, environment, data, occurredAt) {
  const cancelAt = data.scheduled_change?.action === 'cancel' ? data.scheduled_change.effective_at : null;
  await db.query(
    `INSERT INTO paddle_subscriptions AS s
       (id, user_id, customer_id, status, billing_interval, period_end, cancel_at, past_due_since, occurred_at, last_transaction_id, environment)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $4 = 'past_due' THEN $8::timestamptz END, $8::timestamptz, $9, $10)
     ON CONFLICT (id) DO UPDATE SET
       user_id = COALESCE(s.user_id, excluded.user_id),
       customer_id = excluded.customer_id,
       status = excluded.status,
       billing_interval = COALESCE(excluded.billing_interval, s.billing_interval),
       period_end = COALESCE(excluded.period_end, s.period_end),
       cancel_at = excluded.cancel_at,
       past_due_since = CASE WHEN excluded.status = 'past_due' THEN COALESCE(s.past_due_since, excluded.occurred_at) END,
       occurred_at = excluded.occurred_at,
       last_transaction_id = COALESCE(s.last_transaction_id, excluded.last_transaction_id)
     WHERE s.occurred_at IS NULL OR s.occurred_at <= excluded.occurred_at`,
    [data.id, userIdIn(data), data.customer_id, data.status, data.items?.[0]?.price?.billing_cycle?.interval ?? null,
      data.current_billing_period?.ends_at ?? null, cancelAt, occurredAt, data.transaction_id ?? null, environment],
  );
}

// The latest payment on a subscription, so a refund can be matched to it. Can
// arrive before the subscription's own first notification.
async function savePayment(db, environment, data, occurredAt) {
  const total = Number(data.details?.totals?.grand_total ?? 0);
  if (!(total > 0)) return; // e.g. only changing the card
  await db.query(
    `INSERT INTO paddle_subscriptions AS s (id, user_id, customer_id, last_transaction_id, last_transaction_total, last_transaction_at, environment)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET
       user_id = COALESCE(s.user_id, excluded.user_id),
       last_transaction_id = excluded.last_transaction_id,
       last_transaction_total = excluded.last_transaction_total,
       last_transaction_at = excluded.last_transaction_at
     WHERE s.last_transaction_at IS NULL OR s.last_transaction_at <= excluded.last_transaction_at`,
    [data.subscription_id, userIdIn(data), data.customer_id, data.id, total, occurredAt, environment],
  );
}

// Money given back in full for the current period (a refund we approved, or
// one the bank forced): Whiffers+ ends, and so does the subscription, so
// they're never charged again (the refund policy, /refunds).
async function applyRefund(db, api, data) {
  if (data.status !== 'approved' || !['refund', 'chargeback'].includes(data.action)) return;
  const { rows: [sub] } = await db.query('SELECT * FROM paddle_subscriptions WHERE id = $1', [data.subscription_id]);
  if (!sub) { console.error(`[paddle] refund ${data.id} for unknown subscription ${data.subscription_id}`); return; }
  const full = data.type === 'full'
    || (sub.last_transaction_total != null && Number(data.totals?.total ?? 0) >= Number(sub.last_transaction_total));
  if (!full || (sub.last_transaction_id && sub.last_transaction_id !== data.transaction_id)) {
    console.warn(`[paddle] ${data.action} ${data.id} is partial or for an older payment - Whiffers+ left on`);
    return;
  }
  await db.query('UPDATE paddle_subscriptions SET refunded_through = period_end WHERE id = $1', [sub.id]);
  if (sub.status === 'canceled') return;
  try {
    await api.cancelNow(sub.id);
  } catch (err) {
    // They refused (most likely it's already cancelled): trying again won't
    // help. Anything else is thrown, so Paddle sends the notification again.
    if (!(err.status >= 400 && err.status < 500 && err.status !== 429)) throw err;
    console.error(`[paddle] could not cancel refunded ${sub.id} - check it by hand:`, err.message);
  }
}

// One notification, already checked to be from Paddle.
export async function handleEvent({ db, auth, api, config, event, now = Date.now() }) {
  const { event_type: type, occurred_at: occurredAt, data } = event;
  let subscriptionId = null;
  if (type.startsWith('subscription.')) {
    subscriptionId = data.id;
    await saveSubscription(db, config.environment, data, occurredAt);
  } else if (type === 'transaction.completed' && data.subscription_id) {
    subscriptionId = data.subscription_id;
    await savePayment(db, config.environment, data, occurredAt);
  } else if (type.startsWith('adjustment.') && data.subscription_id) {
    subscriptionId = data.subscription_id;
    // The plan goes first even if cancelling then fails and is tried again.
    try { await applyRefund(db, api, data); } finally { await syncFor(db, auth, config, subscriptionId, now); }
  }
  if (subscriptionId) await syncFor(db, auth, config, subscriptionId, now);
  await db.query(
    `INSERT INTO paddle_events (event_id, event_type, occurred_at, object_id, subscription_id, status)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (event_id) DO NOTHING`,
    [event.event_id, type, occurredAt, data?.id ?? null, subscriptionId, data?.status ?? null],
  );
}

async function syncFor(db, auth, config, subscriptionId, now) {
  const { rows: [sub] } = await db.query('SELECT user_id FROM paddle_subscriptions WHERE id = $1', [subscriptionId]);
  if (sub?.user_id) await syncPlan(db, auth, config, sub.user_id, now);
  else if (sub) console.error(`[paddle] subscription ${subscriptionId} has no Whiffers account attached`);
}
