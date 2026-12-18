// Word definitions for the site's Word Lookup, one page of rows at a time,
// so the browser no longer downloads the whole 12-17MB Zyzzyva export.
//
//   GET /defs?lexicon=NWL23&words=RETAINS,NASTIER   ->  { defs: { WORD: "..." } }
//
// Words with no definition are simply left out. Production reads the
// `definitions` table (filled by scripts/import-defs.mjs); the local dev
// server reads defs/data's JSON files straight from disk (createFileDefs).
import express from 'express';
import fs from 'fs';
import path from 'path';

export const DEFS_LEXICONS = ['NWL23', 'CSW24'];
export const MAX_DEFS_WORDS = 100;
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
