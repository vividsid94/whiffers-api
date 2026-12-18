// Fills the `definitions` table from the Zyzzyva exports in defs/data. Run once per
// environment (and again whenever the definitions change):
//
//   DATABASE_URL=... node scripts/import-defs.mjs
//
// Replaces each lexicon's rows inside one transaction, so the table is never
// half-filled for anyone using Word Lookup mid-import.
import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ensureDefsSchema } from '../defs/defs.js';

const dir = fileURLToPath(new URL('../defs/data', import.meta.url));
if (!process.env.DATABASE_URL) {
  console.error('usage: DATABASE_URL=... node scripts/import-defs.mjs');
  process.exit(1);
}
const FILES = { NWL23: 'defs-zyzzyva-nwl23.json', CSW24: 'defs-zyzzyva-csw24.json' };
const BATCH = 5000;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
await ensureDefsSchema(pool);

for (const [lexicon, file] of Object.entries(FILES)) {
  const entries = Object.entries(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM definitions WHERE lexicon = $1', [lexicon]);
    for (let i = 0; i < entries.length; i += BATCH) {
      const chunk = entries.slice(i, i + BATCH);
      await client.query(
        'INSERT INTO definitions (lexicon, word, def) SELECT $1, w, d FROM unnest($2::text[], $3::text[]) AS t(w, d)',
        [lexicon, chunk.map(([w]) => w.toUpperCase()), chunk.map(([, d]) => d)],
      );
    }
    await client.query('COMMIT');
    console.log(`${lexicon}: ${entries.length} definitions`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
await pool.end();
