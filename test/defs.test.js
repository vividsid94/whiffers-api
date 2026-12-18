// Word Lookup definitions (defs/defs.js): query parsing and the file lookup.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseDefsQuery, createFileDefs, MAX_DEFS_WORDS } from '../defs/defs.js';

test('parses lexicon and words, upper-cased and de-duplicated', () => {
  assert.deepEqual(parseDefsQuery({ lexicon: 'nwl23', words: 'qi, Za,QI' }), { lexicon: 'NWL23', words: ['QI', 'ZA'] });
});

test('rejects bad input', () => {
  assert.ok(parseDefsQuery({ lexicon: 'TWL06', words: 'QI' }).error);
  assert.ok(parseDefsQuery({ lexicon: 'NWL23', words: '' }).error);
  assert.ok(parseDefsQuery({ lexicon: 'NWL23', words: 'Q1' }).error);
  const tooMany = Array.from({ length: MAX_DEFS_WORDS + 1 }, (_, i) => `W${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`).join(',');
  assert.ok(parseDefsQuery({ lexicon: 'NWL23', words: tooMany }).error);
});

test('file lookup returns only words that have a definition', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defs-'));
  fs.writeFileSync(path.join(dir, 'defs-zyzzyva-nwl23.json'), JSON.stringify({ QI: 'vital force [n QIS]' }));
  const lookup = createFileDefs(dir);
  assert.deepEqual(await lookup('NWL23', ['QI', 'QX']), { QI: 'vital force [n QIS]' });
});
