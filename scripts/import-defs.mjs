// Force-reloads the `definitions` table from defs/data. Rarely needed: the
// server does this itself on boot (defs/defs.js loadDefsIfStale) whenever
// the table is empty or DEFS_VERSION was bumped.
//
//   DATABASE_URL=... node scripts/import-defs.mjs
import pg from 'pg';
import { ensureDefsSchema, importLexiconDefs, DEFS_LEXICONS } from '../defs/defs.js';

if (!process.env.DATABASE_URL) {
  console.error('usage: DATABASE_URL=... node scripts/import-defs.mjs');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
await ensureDefsSchema(pool);
for (const lexicon of DEFS_LEXICONS) {
  console.log(`${lexicon}: ${await importLexiconDefs(pool, lexicon)} definitions`);
}
await pool.end();
