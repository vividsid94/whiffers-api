// Whiffers+ (PAYMENTS_PLAN.md). Every account has a plan: 'free' or 'plus'.
// planUntil: when a paid plan runs out (set from Paddle's notifications,
// billing/subscriptions.js); null = no end date (gifted by hand with
// scripts/plus.mjs). Neither can be set from the browser (auth.js).

export const PLANS = ['free', 'plus'];

// Has Whiffers+ right now?
export function hasPlus(user, now = Date.now()) {
  if (user?.plan !== 'plus') return false;
  if (user.planUntil == null) return true;
  return new Date(user.planUntil).getTime() > now;
}

// What the browser is told: 'plus' or 'free' (an expired plus is free).
export const planOf = (user, now = Date.now()) => (hasPlus(user, now) ? 'plus' : 'free');
