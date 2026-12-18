// Word definitions for the site's Word Lookup, one page of rows at a time,
// so the browser no longer downloads the whole 12-17MB Zyzzyva export.
//
//   GET /defs?lexicon=NWL23&words=RETAINS,NASTIER   ->  { defs: { WORD: "..." } }
//
// Words with no definition are simply left out. Production reads the
// `definitions` table, which the server fills itself on boot from defs/data
// (loadDefsIfStale) - bump DEFS_VERSION after replacing those files to make
// every environment reload them. The local dev server reads the JSON files
// straight from disk instead (createFileDefs).
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const DEFS_LEXICONS = ['NWL23', 'CSW24'];
export const MAX_DEFS_WORDS = 100;
// Bump when defs/data changes (a new Zyzzyva export) to reload the table.
export const DEFS_VERSION = 1;
export const DEFS_DIR = fileURLToPath(new URL('./data', import.meta.url));
const DEFS_FILES = { NWL23: 'defs-zyzzyva-nwl23.json', CSW24: 'defs-zyzzyva-csw24.json' };
const INSERT_BATCH = 5000;
const WORD_RE = /^[A-Z]{1,15}$/;

export async function ensureDefsSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS definitions (
      lexicon TEXT NOT NULL,
      word TEXT NOT NULL,
      def TEXT NOT NULL,
      PRIMARY KEY (lexicon, word)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS definitions_loaded (
      lexicon TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    )
  `);
}

/** Replaces one lexicon's rows from defs/data, in one transaction. */
export async function importLexiconDefs(pool, lexicon, dir = DEFS_DIR) {
  const entries = Object.entries(JSON.parse(fs.readFileSync(path.join(dir, DEFS_FILES[lexicon]), 'utf8')));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM definitions WHERE lexicon = $1', [lexicon]);
    for (let i = 0; i < entries.length; i += INSERT_BATCH) {
      const chunk = entries.slice(i, i + INSERT_BATCH);
      await client.query(
        'INSERT INTO definitions (lexicon, word, def) SELECT $1, w, d FROM unnest($2::text[], $3::text[]) AS t(w, d)',
        [lexicon, chunk.map(([w]) => w.toUpperCase()), chunk.map(([, d]) => d)],
      );
    }
    await client.query(
      'INSERT INTO definitions_loaded (lexicon, version) VALUES ($1, $2) ON CONFLICT (lexicon) DO UPDATE SET version = $2',
      [lexicon, DEFS_VERSION],
    );
    await client.query('COMMIT');
    return entries.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Boot-time: loads any lexicon whose table rows are missing or older than
 * DEFS_VERSION. Takes about a minute the first time; until then those words
 * just come back without definitions.
 */
export async function loadDefsIfStale(pool, log = console.log) {
  const { rows } = await pool.query('SELECT lexicon, version FROM definitions_loaded');
  const loaded = Object.fromEntries(rows.map((r) => [r.lexicon, r.version]));
  for (const lexicon of DEFS_LEXICONS) {
    if (loaded[lexicon] === DEFS_VERSION) continue;
    const n = await importLexiconDefs(pool, lexicon);
    log(`Definitions: loaded ${n} ${lexicon} words (v${DEFS_VERSION})`);
  }
}

/** lookup(lexicon, words) -> { WORD: def } from the definitions table. */
export function createPgDefs(pool) {
  return async function lookup(lexicon, words) {
    const { rows } = await pool.query(
      'SELECT word, def FROM definitions WHERE lexicon = $1 AND word = ANY($2::text[])',
      [lexicon, words],
    );
    return Object.fromEntries(rows.map((r) => [r.word, r.def]));
  };
}

/** The same lookup from the Zyzzyva JSON files in `dir` (local dev only). */
export function createFileDefs(dir) {
  const files = { NWL23: 'defs-zyzzyva-nwl23.json', CSW24: 'defs-zyzzyva-csw24.json' };
  const cache = new Map();
  const load = (lexicon) => {
    if (!cache.has(lexicon)) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, files[lexicon]), 'utf8'));
      cache.set(lexicon, new Map(Object.entries(raw)));
    }
    return cache.get(lexicon);
  };
  return async function lookup(lexicon, words) {
    const map = load(lexicon);
    const out = {};
    for (const w of words) if (map.has(w)) out[w] = map.get(w);
    return out;
  };
}

/** Parses ?lexicon and ?words; returns { lexicon, words } or { error }. */
export function parseDefsQuery(query) {
  const lexicon = String(query.lexicon ?? '').toUpperCase();
  if (!DEFS_LEXICONS.includes(lexicon)) return { error: 'Unknown lexicon' };
  const words = [...new Set(String(query.words ?? '').toUpperCase().split(',').map((w) => w.trim()).filter(Boolean))];
  if (!words.length) return { error: 'No words' };
  if (words.length > MAX_DEFS_WORDS) return { error: `At most ${MAX_DEFS_WORDS} words` };
  if (!words.every((w) => WORD_RE.test(w))) return { error: 'Bad word' };
  return { lexicon, words };
}

export function createDefsRouter({ lookup }) {
  const router = express.Router();
  router.get('/', async (req, res) => {
    const q = parseDefsQuery(req.query);
    if (q.error) return res.status(400).json({ error: q.error });
    try {
      const defs = await lookup(q.lexicon, q.words);
      // Definitions only change when the import is re-run, so let the
      // browser and any CDN keep them for a day.
      res.set('Cache-Control', 'public, max-age=86400');
      res.json({ defs });
    } catch (err) {
      console.error('defs lookup failed', err);
      res.status(500).json({ error: 'Lookup failed' });
    }
  });
  return router;
}
