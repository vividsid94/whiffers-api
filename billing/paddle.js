// Talking to Paddle (PAYMENTS_PLAN.md, Phase 3 in the whiffers repo): the
// settings, checking that a notification really came from them, and the two
// API calls we make. Paddle is the seller: it takes the money and handles
// cards, tax and receipts; we only hear about subscriptions.

import crypto from 'crypto';

// All from Railway variables, so going from the sandbox to real payments is a
// change of settings, not code. The sandbox and live accounts have different
// values for every one of them:
//   PADDLE_CLIENT_TOKEN    test_... or live_... (public: the browser uses it)
//   PADDLE_API_KEY         secret; needs "customer portal session: write" and
//                          "subscription: write"
//   PADDLE_WEBHOOK_SECRET  secret, from the notification destination
//   PADDLE_PRICE_MONTHLY, PADDLE_PRICE_YEARLY   pri_...
//   PADDLE_SANDBOX_TESTERS  sandbox only: usernames, comma-separated
// null (payments off, /plus says "Coming soon") until the first five are set.
export function paddleConfig(env = process.env) {
  const clientToken = env.PADDLE_CLIENT_TOKEN?.trim();
  const apiKey = env.PADDLE_API_KEY?.trim();
  const webhookSecret = env.PADDLE_WEBHOOK_SECRET?.trim();
  const monthly = env.PADDLE_PRICE_MONTHLY?.trim();
  const yearly = env.PADDLE_PRICE_YEARLY?.trim();
  if (!clientToken || !apiKey || !webhookSecret || !monthly || !yearly) return null;
  const sandbox = !clientToken.startsWith('live_');
  // In the sandbox anyone can "pay" with a published test card. The real site
  // is also where we test (staging shares its server), so there it only works
  // for the accounts named in PADDLE_SANDBOX_TESTERS.
  const testers = (env.PADDLE_SANDBOX_TESTERS ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const testersOnly = sandbox && (testers.length > 0 || !!env.RAILWAY_ENVIRONMENT_NAME);
  return {
    environment: sandbox ? 'sandbox' : 'production',
    clientToken, apiKey, webhookSecret,
    prices: { monthly, yearly },
    // May this account pay, and have what it paid for?
    allows: (user) => !testersOnly || (!!user?.username && testers.includes(user.username)),
    apiUrl: sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com',
  };
}

// Notifications are signed "Paddle-Signature: ts=<seconds>;h1=<hex>", an
// HMAC-SHA256 of "<ts>:<raw body>". There can be several h1 while a secret is
// being replaced. Ones signed over 5 minutes ago are refused (repeats inside
// that are harmless: handling the same event twice changes nothing).
const MAX_AGE_SECONDS = 5 * 60;

export function isFromPaddle(header, rawBody, secret, now = Date.now()) {
  if (typeof header !== 'string' || !Buffer.isBuffer(rawBody)) return false;
  const parts = header.split(';').map((p) => p.trim().split('='));
  const ts = parts.find(([k]) => k === 'ts')?.[1];
  if (!/^\d+$/.test(ts ?? '') || Math.abs(now / 1000 - Number(ts)) > MAX_AGE_SECONDS) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}:`).update(rawBody).digest();
  return parts.some(([k, v]) => {
    if (k !== 'h1' || !/^[0-9a-f]{64}$/i.test(v ?? '')) return false;
    return crypto.timingSafeEqual(Buffer.from(v, 'hex'), expected);
  });
}

export function createPaddleApi(config, fetchImpl = fetch) {
  async function post(path, body) {
    const res = await fetchImpl(`${config.apiUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000), // Paddle gives a notification 5 seconds
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(`Paddle ${path} said ${res.status} ${json?.error?.code ?? ''}`);
      err.status = res.status;
      throw err;
    }
    return json?.data;
  }
  return {
    // A link to Paddle's own page for changing the card, cancelling and
    // invoices. Short-lived: made fresh for every click.
    portalUrl: async (customerId, subscriptionId) =>
      (await post(`/customers/${customerId}/portal-sessions`, { subscription_ids: [subscriptionId] })).urls.general.overview,
    cancelNow: (subscriptionId) => post(`/subscriptions/${subscriptionId}/cancel`, { effective_from: 'immediately' }),
  };
}
