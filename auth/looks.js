// Your look (whiffers/CUSTOMIZATION_PLAN.md): which tile, board and bonus
// square choices exist and which unlock earns each (null = free). A mirror
// of whiffers/src/data/looks.js - keep the two in step. A saved look only
// keeps choices you're allowed; anything else goes back to the default.
//
// A req is an unlock id, or one of:
//   { count: n }        - found at least n unlocks
//   { category: id }    - found every unlock in that category ('any' = any one)
//   { all: true }       - found every unlock

import { ALL_UNLOCK_IDS, UNLOCK_CATEGORY_IDS } from './unlockCatalog.js';

export const LOOK_CHOICES = {
  tile: {
    caramel: null, ivory: null, slate: null,
    bark: 'ten-games', jade: 'fifty-games', obsidian: 'two-hundred-games',
    cheddar: 'cheese-board', gold: 'six-hundred', steel: 'wally-slayer', midnight: 'night-shift',
    neon: 'bingo-machine', marble: 'museum-curator', disco: 'disco',
  },
  board: {
    whiffers: null, plain: null,
    wood: 'daily-regular', chalk: 'clean-sweep', blueprint: 'mad-scientist', minimal: 'minimalist',
    midnight: 'night-shift', felt: 'comeback-kid', obsidian: 'two-hundred-games',
  },
  premium: { jewel: null, contrast: null, soft: 'twisted-rules', mono: 'hard-mode' },
  letters: { classic: null, rounded: 'first-whiff', serif: 'story-time' },
  // Identity: other people see these (profile, friend games, challenges).
  avatar: {
    initial: null, rookie: 'beat-rookie', pro: 'beat-pro', allstar: 'beat-allstar',
    diana: 'dear-diana', wally: 'wally-slayer', clown: 'clowned', skull: 'off-with-his-head',
  },
  // A ring round your avatar (others see it).
  frame: {
    none: null, bronze: { count: 10 }, silver: { count: 30 }, gold: { count: 50 },
    rainbow: { category: 'any' },
  },
  // The game-over ticket when you win (only you see it).
  ticket: { plain: null, gold: 'wally-slayer', holo: 'wallys-nightmare', stamp: 'lockdown' },
  // When your word lands, and after your bingo (only you see them).
  effect: { none: null, ink: 'novice-mistake', chalk: 'clean-sweep', ripple: 'big-fish', typewriter: 'dictionary-diver', pop: 'opening-salvo' },
  celebration: { none: null, slot: 'bingo-machine', spotlight: 'out-in-style', fireworks: 'houdini', drumroll: 'photo-finish' },
  // Moving materials on every tile, and slow background on the board.
  finish: { none: null, holo: 'wallys-nightmare', glow: 'night-shift', ice: 'lockdown', embers: 'six-hundred', woodgrain: 'climbing-the-ladder', glass: 'triple-triple' },
  ambience: { none: null, starfield: 'night-shift', aquarium: 'dead-heat', snow: 'snow-day', arcade: { category: 'arcade' } },
  // Tile sounds and the rack (only you hear and see them).
  sound: { none: null, wood: 'daily-regular', typewriter: 'dictionary-diver', marimba: 'bingo-machine', honk: 'clowned' },
  rack: { none: null, juggle: 'rack-juggler', wooden: 'daily-regular', magnet: 'telestrator' },
};

// Profile banner (others see it): 'none', or any earned board you own.

// Switches (others see them): a sheen on your name, a crown on your avatar.
export const SWITCH_REQS = { shimmer: { all: true }, crown: { category: 'bots' }, constellation: 'bingo-machine' };

const found = (unlocks) => ALL_UNLOCK_IDS.filter((id) => unlocks[id]);
const completeCategory = (unlocks, id) => UNLOCK_CATEGORY_IDS[id]?.every((u) => unlocks[u]) ?? false;
export function meetsReq(req, unlocks) {
  if (req === null || unlocks === null) return true;
  if (typeof req === 'string') return !!unlocks[req];
  if (isObj(req) && Number.isFinite(req.count)) return found(unlocks).length >= req.count;
  if (isObj(req) && req.category === 'any') return Object.keys(UNLOCK_CATEGORY_IDS).some((c) => completeCategory(unlocks, c));
  if (isObj(req) && typeof req.category === 'string') return completeCategory(unlocks, req.category);
  if (isObj(req) && req.all) return ALL_UNLOCK_IDS.every((id) => unlocks[id]);
  return false;
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export const DEFAULT_LOOK = {
  tile: 'caramel', board: 'whiffers', premium: 'jewel', letters: 'classic', points: true, motion: true, coords: true, rackOrder: 'alpha',
  avatar: 'initial', title: null, frame: 'none', crown: false, shimmer: false, ticket: 'plain', effect: 'none', celebration: 'none', finish: 'none', ambience: 'none',
  sound: 'none', rack: 'none', banner: 'none', constellation: false,
};

// unlocks: { [id]: ... } - what this account has found. null checks only
// the shape (cleanData); mergeData then checks it against the unlocks.
export function cleanLook(input, unlocks = {}) {
  const look = { ...DEFAULT_LOOK };
  if (!isObj(input)) return look;
  for (const [slot, choices] of Object.entries(LOOK_CHOICES)) {
    const id = input[slot];
    if (typeof id !== 'string' || !Object.hasOwn(choices, id)) continue;
    if (meetsReq(choices[id], unlocks)) look[slot] = id;
  }
  {
    const req = LOOK_CHOICES.board[input.banner];
    if (typeof input.banner === 'string' && req && meetsReq(req, unlocks)) look.banner = input.banner;
  }
  for (const [key, req] of Object.entries(SWITCH_REQS)) if (input[key] === true && meetsReq(req, unlocks)) look[key] = true;
  if (typeof input.points === 'boolean') look.points = input.points;
  if (typeof input.motion === 'boolean') look.motion = input.motion;
  if (typeof input.coords === 'boolean') look.coords = input.coords;
  if (input.rackOrder === 'alpha' || input.rackOrder === 'drawn') look.rackOrder = input.rackOrder;
  // Title: the name of an unlock you've found (the site shows its name).
  if (typeof input.title === 'string' && /^[a-z0-9-]{1,40}$/.test(input.title) && (unlocks === null || unlocks[input.title])) look.title = input.title;
  return look;
}

// What other people see of someone, from their saved data.
export function identityFrom(data) {
  const look = cleanLook(data?.settings?.look, data?.unlocks ?? {});
  return { avatar: look.avatar, title: look.title, frame: look.frame, crown: look.crown, shimmer: look.shimmer, banner: look.banner };
}

// The same for a seat or a challenge (null identity: a guest, or unknown).
export const publicIdentity = (identity) => ({
  avatar: identity?.avatar ?? null,
  title: identity?.title ?? null,
  frame: identity?.frame ?? null,
  crown: identity?.crown === true,
  shimmer: identity?.shimmer === true,
  // Whiffers+ (auth/plan.js): the badge by their name.
  plus: identity?.plus === true,
  // Their level (auth/levels.js).
  level: identity?.level ?? null,
});
