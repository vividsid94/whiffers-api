// Adds newly made Daily Starter days to the end of mini/boards.json:
//   node scripts/add-mini-boards.mjs ../scrabble-move-generator/new-boards.json
// How to make them: whiffers/MINI_DAILY_PLAN.md, "Making more days".

import fs from 'node:fs';

const path = new URL('../mini/boards.json', import.meta.url);
const file = JSON.parse(fs.readFileSync(path, 'utf8'));
const more = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

const stop = (why) => { console.error(`Nothing added: ${why}`); process.exit(1); };
const dayAfter = (date) => new Date(Date.parse(`${date}T12:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// The old days have to go on working, so the board itself can't have changed.
for (const key of ['size', 'tiles', 'premiums']) {
  if (JSON.stringify(file[key]) !== JSON.stringify(more[key])) stop(`${key} isn't the same as before`);
}
for (const day of more.days) {
  const next = dayAfter(file.days.at(-1).date);
  if (day.date !== next) stop(`the next day should be ${next}, not ${day.date}`);
  file.days.push(day);
}
fs.writeFileSync(path, JSON.stringify(file, null, 1));
console.log(`Added ${more.days.length} days. The last one is now ${file.days.at(-1).date}.`);
