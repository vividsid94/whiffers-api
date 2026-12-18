// Whiffers+ plan on accounts (auth/plan.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasPlus, planOf } from '../auth/plan.js';
import { publicUser } from '../auth/mount.js';

test('plus with no end date, with a future date, and expired', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  assert.equal(hasPlus({ plan: 'plus', planUntil: null }, now), true);
  assert.equal(hasPlus({ plan: 'plus', planUntil: '2027-01-01T00:00:00Z' }, now), true);
  assert.equal(hasPlus({ plan: 'plus', planUntil: '2026-12-01T00:00:00Z' }, now), false);
  assert.equal(hasPlus({ plan: 'free' }, now), false);
  assert.equal(hasPlus({}, now), false);
  assert.equal(planOf({ plan: 'plus', planUntil: '2026-12-01T00:00:00Z' }, now), 'free');
});

test('publicUser tells the browser the plan', () => {
  assert.equal(publicUser({ id: 'u1', name: 'Sid', plan: 'plus', planUntil: null }).plan, 'plus');
  assert.equal(publicUser({ id: 'u2', name: 'Kev' }).plan, 'free');
});
