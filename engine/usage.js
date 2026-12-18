// Daily allowances for the Whiffers+ features (PAYMENTS_PLAN.md): how many
// times each account has used a counted feature today (US Eastern: the day turns over at midnight New York time), kept in
// Postgres so every server agrees. engine/routes.js takes one use before
// relaying and gives it back if the move generator fails.
//
// take(userId, feature, limit) -> the new count, or null if already at the limit.
// giveBack(userId, feature)    -> undo one take (a failed call).
// used(userId)                 -> { feature: count } for today.

// en-CA formats as YYYY-MM-DD. America/New_York follows daylight saving, so
// it's always local midnight there (EST in winter, EDT in summer).
const EASTERN_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
export const today = (now = Date.now()) => EASTERN_DAY.format(new Date(now));

export async function ensureUsageSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS engine_usage (
      user_id  TEXT NOT NULL,
      day      DATE NOT NULL,
      feature  TEXT NOT NULL,
      count    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day, feature)
    );
  `);
}

export function createPgUsage(pool, { now = Date.now } = {}) {
  let ready = null;
  const schema = () => (ready ??= ensureUsageSchema(pool).catch((err) => { ready = null; throw err; }));
  return {
    async take(userId, feature, limit) {
      await schema();
      // One statement, so two calls at once can't both slip under the limit.
      const { rows } = await pool.query(
        `INSERT INTO engine_usage (user_id, day, feature, count) VALUES ($1, $2, $3, 1)
         ON CONFLICT (user_id, day, feature) DO UPDATE SET count = engine_usage.count + 1
         WHERE engine_usage.count < $4
         RETURNING count`,
        [userId, today(now()), feature, limit],
      );
      return rows.length ? rows[0].count : null;
    },
    async giveBack(userId, feature) {
      await schema();
      await pool.query(
        'UPDATE engine_usage SET count = count - 1 WHERE user_id = $1 AND day = $2 AND feature = $3 AND count > 0',
        [userId, today(now()), feature],
      );
    },
    async used(userId) {
      await schema();
      const { rows } = await pool.query('SELECT feature, count FROM engine_usage WHERE user_id = $1 AND day = $2', [userId, today(now())]);
      return Object.fromEntries(rows.map((r) => [r.feature, r.count]));
    },
  };
}

// For tests and servers without a database (forgets on restart).
export function createMemoryUsage({ now = Date.now } = {}) {
  const counts = new Map();
  const key = (userId, feature) => `${today(now())}|${userId}|${feature}`;
  return {
    async take(userId, feature, limit) {
      const k = key(userId, feature);
      const n = counts.get(k) ?? 0;
      if (n >= limit) return null;
      counts.set(k, n + 1);
      return n + 1;
    },
    async giveBack(userId, feature) {
      const k = key(userId, feature);
      if ((counts.get(k) ?? 0) > 0) counts.set(k, counts.get(k) - 1);
    },
    async used(userId) {
      const prefix = `${today(now())}|${userId}|`;
      return Object.fromEntries([...counts].filter(([k]) => k.startsWith(prefix)).map(([k, n]) => [k.slice(prefix.length), n]));
    },
  };
}
