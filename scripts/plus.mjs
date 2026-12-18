// Whiffers+ by hand (PAYMENTS_PLAN.md, Phase 1): for testing, and for
// gifting it (Sid's and Kevin's accounts have it for good).
//
//   node scripts/plus.mjs give <username>                  no end date
//   node scripts/plus.mjs give <username> --until 2027-06-30
//   node scripts/plus.mjs remove <username>                back to free
//   node scripts/plus.mjs list
//
// Uses DATABASE_URL (production or staging) when it's set, otherwise the
// local dev database in .local/pglite - stop the local dev server first, as
// PGlite can only be open in one process at a time. The site picks the
// change up the next time it checks who's signed in (a page load).

import { fileURLToPath } from 'url';
import { createAuth } from '../auth/auth.js';
import { ensureAuthSchema } from '../auth/mount.js';
import { hasPlus } from '../auth/plan.js';

process.env.BETTER_AUTH_SECRET ||= 'local-dev-auth-secret-0123456789abcdef';

async function openDatabase() {
  if (process.env.DATABASE_URL) {
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    return { database: pool, close: () => pool.end(), where: 'DATABASE_URL' };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { PGliteDialect } = await import('kysely-pglite-dialect');
  const pglite = new PGlite(fileURLToPath(new URL('../.local/pglite', import.meta.url)));
  return { database: { dialect: new PGliteDialect(pglite), type: 'postgres' }, close: () => pglite.close(), where: 'local .local/pglite' };
}

const findByUsername = (ctx, name) => ctx.adapter.findOne({ model: 'user', where: [{ field: 'username', value: name.toLowerCase() }] });
const shown = (u) => u.displayUsername || u.username || u.name;
const until = (u) => (u.planUntil ? `until ${new Date(u.planUntil).toISOString().slice(0, 10)}` : 'no end date');

const args = process.argv.slice(2);
const [command, name] = args;
const untilArg = args.includes('--until') ? args[args.indexOf('--until') + 1] : null;

const db = await openDatabase();
const auth = createAuth({ database: db.database });
await ensureAuthSchema(auth);
const ctx = await auth.$context;
console.log(`(using ${db.where})`);

try {
  if (command === 'give' || command === 'remove') {
    if (!name) throw new Error(`Usage: node scripts/plus.mjs ${command} <username>`);
    const user = await findByUsername(ctx, name);
    if (!user) throw new Error(`No account called ${name}.`);
    if (command === 'give') {
      let planUntil = null;
      if (untilArg) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(untilArg)) throw new Error('--until takes a date like 2027-06-30.');
        planUntil = new Date(`${untilArg}T23:59:59Z`);
        if (planUntil.getTime() <= Date.now()) throw new Error('That date has already passed.');
      }
      const updated = await ctx.internalAdapter.updateUser(user.id, { plan: 'plus', planUntil });
      console.log(`${shown(user)} has Whiffers+ (${until(updated)}).`);
    } else {
      await ctx.internalAdapter.updateUser(user.id, { plan: 'free', planUntil: null });
      console.log(`${shown(user)} is back on the free plan.`);
    }
  } else if (command === 'list') {
    const users = await ctx.adapter.findMany({ model: 'user', where: [{ field: 'plan', value: 'plus' }] });
    if (!users.length) console.log('Nobody has Whiffers+.');
    for (const u of users) console.log(`${shown(u)}  ${hasPlus(u) ? until(u) : `expired ${until(u).slice(6)}`}`);
  } else {
    console.log('Usage: node scripts/plus.mjs give <username> [--until YYYY-MM-DD] | remove <username> | list');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
