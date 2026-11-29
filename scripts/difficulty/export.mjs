// Puzzle difficulty, step 1 (whiffers/PUZZLE_DIFFICULTY_PLAN.md): copies the
// cached annotated games and player ratings out of the database ONCE, so
// everything after this runs on your own computer.
//
//   node scripts/difficulty/export.mjs
//
// Uses DATABASE_URL if it's set, otherwise asks for it at a hidden prompt (it
// isn't shown, saved or logged). Only reads; never writes to the database.
//
// Writes (gitignored):
//   .local/difficulty/games.jsonl     { id, lexicon, gcg }
//   .local/difficulty/players.jsonl   { id, twl, csw, curr }
//
// Railway cost: one read of the game text, roughly 100-250 MB - about a cent.
// No move generator calls.

import fs from 'fs';
import readline from 'readline';
import { fileURLToPath } from 'url';
import pg from 'pg';

const OUT_DIR = fileURLToPath(new URL('../../.local/difficulty/', import.meta.url));
const BATCH = 2000;

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s) => { if (s.includes(question)) write(s); };
    rl.question(question, (answer) => { rl.output.write('\n'); rl.close(); resolve(answer.trim()); });
  });
}

function askVisible(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

let url = process.env.DATABASE_URL || await askHidden('Database URL (hidden): ');
if (!url) { console.error('No database URL given.'); process.exit(1); }

// Railway's own DATABASE_URL uses its internal address, which only works
// inside Railway. Swap in the public TCP proxy (Postgres -> Settings ->
// Public networking, e.g. altaria.proxy.rlwy.net:36209). The host and port
// aren't secret, so they're typed in the open.
const parsedUrl = new URL(url);
if (parsedUrl.hostname.endsWith('.railway.internal')) {
  const hostPort = await askVisible('That is the internal address. Public host:port (Postgres -> Settings -> Public networking): ');
  const m = hostPort.match(/^([\w.-]+):(\d+)$/);
  if (!m) { console.error('Expected something like altaria.proxy.rlwy.net:36209'); process.exit(1); }
  parsedUrl.hostname = m[1];
  parsedUrl.port = m[2];
  url = parsedUrl.toString();
}
console.log(`Connecting to ${parsedUrl.hostname}:${parsedUrl.port}, database "${decodeURIComponent(parsedUrl.pathname.slice(1))}"`);

const pool = new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
fs.mkdirSync(OUT_DIR, { recursive: true });

try {
  // Make sure this is the database with the cross-tables data.
  const { rows: tables } = await pool.query(
    `SELECT table_schema, table_name FROM information_schema.tables
     WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`,
  );
  const names = tables.map((t) => t.table_name);
  const missing = ['players', 'annotated_games'].filter((n) => !names.includes(n));
  if (missing.length) {
    const { rows: [{ db }] } = await pool.query('SELECT current_database() AS db');
    const { rows: dbs } = await pool.query('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1');
    console.error(`This database has no ${missing.join(' or ')} table - it's probably not the one with the cross-tables data.`);
    console.error(`Connected to database "${db}". Databases on this server: ${dbs.map((d) => d.datname).join(', ')}`);
    console.error(`Tables (${names.length}): ${tables.map((t) => `${t.table_schema}.${t.table_name}`).join(', ') || '(none)'}`);
    process.exitCode = 1;
    process.exit();
  }

  // Players: one small query.
  const { rows: players } = await pool.query('SELECT playerid, twlrating, cswrating, currrating FROM players');
  fs.writeFileSync(OUT_DIR + 'players.jsonl', players.map((p) => JSON.stringify({
    id: p.playerid, twl: p.twlrating, csw: p.cswrating, curr: p.currrating,
  })).join('\n') + '\n');
  console.log(`players: ${players.length}`);

  // Games: in id order, a batch at a time, so nothing big sits in memory.
  const out = fs.createWriteStream(OUT_DIR + 'games.jsonl');
  let after = 0;
  let count = 0;
  let bytes = 0;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT annotatedid, lexicon, gcg_text FROM annotated_games
       WHERE annotatedid > $1 AND gcg_text IS NOT NULL
       ORDER BY annotatedid LIMIT $2`,
      [after, BATCH],
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const line = JSON.stringify({ id: r.annotatedid, lexicon: r.lexicon, gcg: r.gcg_text }) + '\n';
      bytes += line.length;
      if (!out.write(line)) await new Promise((resolve) => out.once('drain', resolve));
    }
    count += rows.length;
    after = rows[rows.length - 1].annotatedid;
    process.stdout.write(`\rgames: ${count} (${(bytes / 1e6).toFixed(0)} MB)`);
  }
  await new Promise((resolve) => out.end(resolve));
  console.log(`\ndone -> ${OUT_DIR}`);
} finally {
  await pool.end();
}
