// Whiffers+ payments (billing/), over HTTP on PGlite with signed
// notifications and a stand-in for Paddle's API.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { createAuth } from '../auth/auth.js';
import { ensureAuthSchema } from '../auth/mount.js';
import { hasPlus } from '../auth/plan.js';
import { mountBilling } from '../billing/routes.js';
import { ensureBillingSchema, handleEvent, paidUntil } from '../billing/subscriptions.js';
import { paddleConfig, isFromPaddle } from '../billing/paddle.js';

const SECRET = 'pdl_ntfset_test';
const env = {
  BETTER_AUTH_SECRET: 'test-auth-secret-0123456789abcdef',
  PADDLE_CLIENT_TOKEN: 'test_abc', PADDLE_API_KEY: 'key', PADDLE_WEBHOOK_SECRET: SECRET,
  PADDLE_PRICE_MONTHLY: 'pri_m', PADDLE_PRICE_YEARLY: 'pri_y',
};
const DAY = 86400000;
const at = (days) => new Date(Date.now() + days * DAY).toISOString();
const db = new PGlite();
const auth = createAuth({ database: { dialect: new PGliteDialect(db), type: 'postgres' }, env });
const calls = [];
let apiStatus = 200;
const fetchImpl = async (url, opts) => {
  calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
  return new Response(JSON.stringify({ data: { urls: { general: { overview: 'https://portal.example/x' } } } }), { status: apiStatus });
};
let server; let base; let n = 0;

before(async () => {
  await ensureAuthSchema(auth);
  await ensureBillingSchema(db);
  const app = express();
  mountBilling(app, { db, auth, env, fetchImpl });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://localhost:${server.address().port}`;
});
after(async () => { server.close(); await db.close(); });

const sign = (body, ts = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `ts=${ts};h1=${crypto.createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')}`;
async function send(type, data, occurredAt = new Date().toISOString(), header) {
  const body = JSON.stringify({ event_id: `evt_${n += 1}`, event_type: type, occurred_at: occurredAt, data });
  return fetch(`${base}/billing/paddle`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Paddle-Signature': header ?? sign(body) }, body });
}
const newUser = async (extra = {}) => {
  n += 1;
  return (await (await auth.$context).internalAdapter.createUser({ email: `p${n}@example.com`, name: `P${n}`, emailVerified: true, ...extra })).id;
};
const user = async (id) => (await auth.$context).adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
const isPlus = async (id) => hasPlus(await user(id));
const sub = (id, userId, more = {}) => ({
  id, status: 'active', customer_id: 'ctm_1', custom_data: { userId }, scheduled_change: null,
  current_billing_period: { starts_at: at(0), ends_at: at(30) },
  items: [{ price: { id: 'pri_m', billing_cycle: { interval: 'month', frequency: 1 } } }], ...more,
});
const paid = (id, subId, userId) => ({ id, subscription_id: subId, customer_id: 'ctm_1', custom_data: { userId }, details: { totals: { grand_total: '499' } } });

test('payments are off until everything is set, and the sandbox is for named testers only on Railway', () => {
  assert.equal(paddleConfig({}), null);
  assert.equal(paddleConfig({ ...env, PADDLE_API_KEY: '' }), null);
  assert.equal(paddleConfig(env).environment, 'sandbox');
  const prod = { ...env, RAILWAY_ENVIRONMENT_NAME: 'production' };
  assert.equal(paddleConfig(env).allows(null), true);
  assert.equal(paddleConfig(prod).allows({ username: 'sid' }), false);
  const some = paddleConfig({ ...prod, PADDLE_SANDBOX_TESTERS: 'Sid, kevin' });
  assert.deepEqual([{ username: 'sid' }, { username: 'kevin' }, { username: 'eve' }, { username: null }, null].map(some.allows), [true, true, false, false, false]);
  const live = paddleConfig({ ...env, PADDLE_CLIENT_TOKEN: 'live_abc', RAILWAY_ENVIRONMENT_NAME: 'production' });
  assert.equal(live.apiUrl, 'https://api.paddle.com');
  assert.equal(live.allows(null), true);
});

test('only correctly signed, recent notifications count', async () => {
  const id = await newUser();
  assert.equal((await send('subscription.created', sub('sub_forged', id), undefined, 'ts=1;h1=00')).status, 401);
  assert.equal(await isPlus(id), false);
  const body = Buffer.from('{"a":1}');
  const now = Math.floor(Date.now() / 1000);
  assert.equal(isFromPaddle(sign(body), body, SECRET), true);
  assert.equal(isFromPaddle(sign(body, now, 'wrong'), body, SECRET), false);
  assert.equal(isFromPaddle(sign(body, now - 600), body, SECRET), false);
  assert.equal(isFromPaddle(sign(body), Buffer.from('{"a":2}'), SECRET), false);
  assert.equal(isFromPaddle(`${sign(body, now, 'old')};${sign(body, now).split(';')[1]}`, body, SECRET), true);
  assert.equal(isFromPaddle(undefined, body, SECRET), false);
});

test('subscribing turns Whiffers+ on; cancelling keeps it to the end of the period', async () => {
  const id = await newUser();
  assert.equal((await send('subscription.created', sub('sub_a', id))).status, 200);
  assert.equal(await isPlus(id), true);
  const end = at(30);
  await send('subscription.updated', sub('sub_a', id, { scheduled_change: { action: 'cancel', effective_at: end } }));
  assert.equal(new Date((await user(id)).planUntil).toISOString(), end);
  await send('subscription.canceled', sub('sub_a', id, { status: 'canceled', current_billing_period: null }));
  assert.equal(await isPlus(id), false);
});

test('older news arriving late changes nothing', async () => {
  const id = await newUser();
  await send('subscription.canceled', sub('sub_b', id, { status: 'canceled', current_billing_period: null }), at(0));
  await send('subscription.created', sub('sub_b', id), at(-1));
  assert.equal(await isPlus(id), false);
});

test('a payment can arrive before its subscription', async () => {
  const id = await newUser();
  await send('transaction.completed', paid('txn_c', 'sub_c', id));
  assert.equal(await isPlus(id), false);
  await send('subscription.created', sub('sub_c', id));
  assert.equal(await isPlus(id), true);
});

test('a full refund ends Whiffers+ and cancels; a pending, partial or old one does not', async () => {
  const id = await newUser();
  await send('subscription.created', sub('sub_d', id));
  await send('transaction.completed', paid('txn_d', 'sub_d', id));
  const refund = (more) => ({ id: 'adj_1', action: 'refund', type: 'full', status: 'approved', subscription_id: 'sub_d', transaction_id: 'txn_d', totals: { total: '499' }, ...more });
  calls.length = 0;
  await send('adjustment.created', refund({ status: 'pending_approval' }));
  await send('adjustment.updated', refund({ type: 'partial', totals: { total: '100' } }));
  await send('adjustment.updated', refund({ transaction_id: 'txn_older' }));
  assert.equal(await isPlus(id), true);
  assert.equal(calls.length, 0);
  // Paddle's API down: the plan still ends, and the notification is retried.
  apiStatus = 503;
  assert.equal((await send('adjustment.updated', refund())).status, 500);
  assert.equal(await isPlus(id), false);
  apiStatus = 200;
  assert.equal((await send('adjustment.updated', refund())).status, 200);
  assert.deepEqual(calls.at(-1), { url: 'https://sandbox-api.paddle.com/subscriptions/sub_d/cancel', body: { effective_from: 'immediately' }, auth: 'Bearer key' });
});

test('a failed card keeps Whiffers+ for a week from the first failure', async () => {
  const id = await newUser();
  await send('subscription.created', sub('sub_e', id), at(-40));
  await send('subscription.past_due', sub('sub_e', id, { status: 'past_due' }), at(-3));
  await send('subscription.updated', sub('sub_e', id, { status: 'past_due' }), at(-1));
  assert.equal(await isPlus(id), true);
  const left = (new Date((await user(id)).planUntil) - Date.now()) / DAY;
  assert.ok(left > 3.9 && left < 4.1, String(left));
  await send('subscription.updated', sub('sub_e', id), at(0));
  assert.equal(await isPlus(id), true);
  assert.equal(paidUntil({ status: 'paused', period_end: at(5) }), 0);
});

test('Whiffers+ given for good is left alone', async () => {
  const id = await newUser({ plan: 'plus' });
  await send('subscription.created', sub('sub_f', id));
  await send('subscription.canceled', sub('sub_f', id, { status: 'canceled', current_billing_period: null }));
  const u = await user(id);
  assert.equal(u.plan, 'plus');
  assert.equal(u.planUntil, null);
});

test('a sandbox payment by someone who is not a tester gives nothing', async () => {
  const id = await newUser();
  const config = paddleConfig({ ...env, PADDLE_SANDBOX_TESTERS: 'sid' });
  await handleEvent({ db, auth, api: null, config, event: { event_id: 'evt_x', event_type: 'subscription.created', occurred_at: at(0), data: sub('sub_x', id) } });
  assert.equal(await isPlus(id), false);
});

test('an unknown account or an event we do not use is accepted quietly', async () => {
  assert.equal((await send('subscription.created', sub('sub_g', 'nobody'))).status, 200);
  assert.equal((await send('customer.created', { id: 'ctm_9' })).status, 200);
});

test('/me/plan: checkout for anyone, your subscription and its portal only for you', async () => {
  const guest = await (await fetch(`${base}/me/plan`)).json();
  assert.deepEqual(guest, { checkout: { environment: 'sandbox', clientToken: 'test_abc', prices: { monthly: 'pri_m', yearly: 'pri_y' } }, subscription: null });
  assert.ok(!JSON.stringify(guest).includes('pdl_ntfset'));
  assert.equal((await fetch(`${base}/me/plan/portal`, { method: 'POST' })).status, 401);

  const id = await newUser();
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(id);
  const cookie = `${ctx.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${crypto.createHmac('sha256', env.BETTER_AUTH_SECRET).update(session.token).digest('base64')}`)}`;
  assert.equal((await fetch(`${base}/me/plan/portal`, { method: 'POST', headers: { cookie } })).status, 404);
  await send('subscription.created', sub('sub_h', id, { customer_id: 'ctm_h' }));
  const mine = (await (await fetch(`${base}/me/plan`, { headers: { cookie } })).json()).subscription;
  assert.equal(mine.interval, 'month');
  assert.ok(mine.renewsAt && !mine.endsAt && !mine.pastDue);
  calls.length = 0;
  assert.deepEqual(await (await fetch(`${base}/me/plan/portal`, { method: 'POST', headers: { cookie } })).json(), { url: 'https://portal.example/x' });
  assert.equal(calls[0].url, 'https://sandbox-api.paddle.com/customers/ctm_h/portal-sessions');
});
