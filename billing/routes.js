// Payments over HTTP:
//   POST /billing/paddle   Paddle's notifications (signed; no CORS)
//   GET  /me/plan          what /plus needs: { checkout, subscription }
//   POST /me/plan/portal   a link to Paddle's page for card changes,
//                          cancelling and invoices: { url }
// Goes in before index.js's express.json(): the signature is over the raw body.

import express from 'express';
import rateLimit from 'express-rate-limit';
import { authCors, optionalUser, requireUser } from '../auth/mount.js';
import { paddleConfig, isFromPaddle, createPaddleApi } from './paddle.js';
import { handleEvent, currentSubscription } from './subscriptions.js';

const iso = (v) => (v == null ? null : new Date(v).toISOString());

export function mountBilling(app, { db, auth, env = process.env, fetchImpl = fetch }) {
  const config = paddleConfig(env);
  const api = config && createPaddleApi(config, fetchImpl);

  if (config) {
    console.log(`Payments on (Paddle ${config.environment})`);
    app.post('/billing/paddle', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
      if (!isFromPaddle(req.get('paddle-signature'), req.body, config.webhookSecret)) return res.status(401).json({ error: 'bad_signature' });
      let event;
      try { event = JSON.parse(req.body.toString('utf8')); } catch { event = null; }
      if (!event?.event_id || typeof event.event_type !== 'string' || !event.data) return res.status(400).json({ error: 'bad_event' });
      try {
        await handleEvent({ db, auth, api, config, event });
        res.json({ ok: true });
      } catch (err) {
        // Anything but a 200 and Paddle sends it again later.
        console.error(`[paddle] ${event.event_type} ${event.event_id} failed:`, err.message);
        res.status(500).json({ error: 'try_again' });
      }
    });
  }

  const plan = express.Router();
  plan.use(authCors(env));
  plan.get('/', optionalUser(auth), async (req, res) => {
    try {
      const sub = req.user && config ? await currentSubscription(db, config.environment, req.user.id) : null;
      res.set('Cache-Control', 'no-store');
      res.json({
        // All public: the browser opens Paddle's checkout with it.
        checkout: config?.allows(req.user) ? { environment: config.environment, clientToken: config.clientToken, prices: config.prices } : null,
        subscription: sub && {
          interval: sub.billing_interval,
          pastDue: sub.status === 'past_due',
          renewsAt: sub.cancel_at || sub.status === 'past_due' ? null : iso(sub.period_end),
          endsAt: iso(sub.cancel_at),
        },
      });
    } catch (err) {
      console.error('GET /me/plan failed:', err.message);
      res.status(500).json({ error: 'Could not load your plan' });
    }
  });
  const portalLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
  plan.post('/portal', portalLimit, requireUser(auth), async (req, res) => {
    try {
      const sub = config && await currentSubscription(db, config.environment, req.user.id);
      if (!sub?.customer_id) return res.status(404).json({ error: 'no_subscription' });
      res.json({ url: await api.portalUrl(sub.customer_id, sub.id) });
    } catch (err) {
      console.error('POST /me/plan/portal failed:', err.message);
      res.status(502).json({ error: 'Could not open your subscription' });
    }
  });
  app.use('/me/plan', plan);
}
