// Drawbacks mode for server-run games: each side plays under a handicap
// ("drawback"). The rules themselves live in ONE place - the Go move
// generator's drawbacks.go - and this module asks it about each turn:
//
//   /drawback-moves  which moves a player's drawback allows (judging the
//                    human's move, picking the bot's), plus the panel info
//   /drawback-loss   whose lose condition broke after a turn / at game end
//
// What lives here is the game around those rules: dealing the drawbacks,
// per-game and per-turn rolls (Minefield zones, Shifting Sands squares,
// Quota numbers - rolled and kept on the server so they can't be peeked or
// rerolled), turning the engine's history into Go's turn format, ending the
// game on a broken lose condition, Nerf War's hidden score, and Wally
// stepping in when neither side can open.
//
// state.drawbacks = {
//   ids: { 1, 2 },                 each side's drawback id
//   zones: [{ row, col, holder }], Minefield's 3x3 zones
//   rolls: { [turnIndex]: { quota?, blocked? } }   rolled for whoever moves then
//   loss: null | { player, reason } | { both: true, reason }
//   wallyHiddenPoints,             Nerf War points Wally's board hides until the end
//   hiddenPoints: { 1, 2 }         multiplayer: the same, for either player (hidden
//                                  from their opponent until the end)
//   boardBeforeLastPlay,           for I'll Take That
//   turnInfo: { turnIndex, playableCount, canExchange, forced, opened } (the human's turn)
//   changed: { 1: [{ now, was }], 2: [...] }  Demotion / Unusual: rack tiles that
//                                  aren't their original letter any more
//   playedChanged: [{ now, was }]  such tiles that went onto the board (for good)
//   values: { 1: { rack: [{ letter, value }], board: { "r,c": value } }, 2: ... }
//                                  Regicide / Decay / Goose Egg: what tiles are worth
//                                  to that player, where it isn't the normal value
//                                  (rack: one entry per affected copy)
//   regicideBag: [{ holder, letter, fromEnd }]  Regicide tiles exchanged back into
//                                  the bag (still 0 if their holder draws them again)
//   valueTurn                      the turn the start-of-turn zeroing last ran on
//   marked: { [holder]: [[r, c]] } Blast Door's 8 squares (shown to their holder)
//   giftPoints: { 1, 2 }           Divine Gift: points a player has really scored
//                                  but doesn't see until the end (the opponent's gift)
//   burned: { [holder]: [[r, c]] } Scorched Earth's squares, off-limits to the
//                                  holder for good (the opponent isn't told)
//   bombs: { [holder]: [[r, c]] }  Demolition Derby's bombs. Nobody is told where;
//                                  the holder sees how many
//   squareTurn                     the turn those two were last added to
//   endPenalties: { 1, 2 }         Chromophobia / Blast Door: points taken at game end
// }

import crypto from 'crypto';
import { buildBoardForRequest, GO_SERVICE_URL } from '../rules/boardRequest.js';
import { alphabetizeRack, removeTilesByCount } from '../rules/rack.js';
import { letterScores } from '../rules/scoreFunctions.js';
import { PREMIUM_GRID } from '../rules/staticData.js';
import {
  afterScorelessTurn, applyBotMove, applyExchange, applyPass, applyHumanPlay, finalizeDrawbackLoss, finalizeNow, MoveError,
} from './engine.js';

// Every drawback the Go registry has: the original #1-#40, plus the new ones
// as they're built (his list, #41-#64). Add an id here when its rule lands
// in drawbacks.go.
export const DRAWBACK_IDS = [
  ...Array.from({ length: 40 }, (_, i) => i + 1),
  43, 45, 46, 47, 49, 58, 61, // batch 1
  42, 44, 50, 54, 55, 56, 62, 100, // batch 2 (100: Peer Pressure, shown as #72; 101/102 retired)
  48, 57, // batch 3
  41, 60, // batch 4
  53, 63, // batch 5
  51, 52, 64, // batch 6
  // Kevin's December batch: 105 = Bing0 (#0), 103/104 = Budget Shortage
  // (#101/#102) - see drawbacks.go.
  65, 66, 67, 68, 69, 70, 71, 103, 104, 105,
  73, 74, 75, 76, // Kevin, 2026-12-31
];
const QUOTA = 14;
const SHIFTING_SANDS = 7;
const SHIFTING_SANDS_SHARE = 0.2; // of the empty squares, rolled each turn
const MINEFIELD = 38;
const DROP_ZONE = 44;
const GHOSTLY_PRESENCE = 55;
const GHOST_CHANCE = 0.2;
const FLAVOR_OF_THE_DAY = 62;
const DEVIL = 57;
const SHORT_HANDED = 41;
const SHORT_HANDED_RACK = 6;
const RESTLESSNESS = 60;
const DEMOTION = 53;
const UNUSUAL = 63;
const UNUSUAL_CHANCE = 1 / 3;
const REGICIDE = 51;
const DECAY = 52;
const GOOSE_EGG = 64;
const GOOSE_EGGS = 2;
const VALUED = new Set([REGICIDE, DECAY, GOOSE_EGG]);
const LETTER_OF_THE_LAW = 67;
const CHROMOPHOBIA = 68;
const CHROMOPHOBIA_COST = 5;
const DIVINE_GIFT = 69;
const BLAST_DOOR = 70;
const BLAST_DOOR_SQUARES = 10;
const BLAST_DOOR_COST = 25;
const SANDBAG = 71;
const BUDGET_SHORTAGE = 103;
const BUDGET_SHORTAGE_REDUX = 104;
const BING0 = 105;
const SCORCHED_EARTH = 73;
const SCORCHED_SQUARES = 2;
const DEMOLITION_DERBY = 74;
const DEAD_WEIGHT = 75;
const FOXBLOCK = 76;
// Drawbacks whose score cut would give the drawback away - the holder's
// board shows normal scores to their opponent until the game ends (Wally in
// bot games, either player in multiplayer).
const HIDDEN_SCORE_CUTS = new Set([17, 48, 55, REGICIDE, DECAY, GOOSE_EGG, SANDBAG, BUDGET_SHORTAGE, BUDGET_SHORTAGE_REDUX, BING0, DEAD_WEIGHT]);
// Demotion: each letter drops to the next in its chain (the last stays put),
// a blank drops to S. Same as drawbacks.go demotionChains - keep in step.
const DEMOTES_TO = { '?': 'S' };
for (const chain of ['EAIOU', 'ZXJKQ', 'SRNTL', 'HMDCYPBFGWV']) {
  for (let i = 0; i + 1 < chain.length; i++) DEMOTES_TO[chain[i]] = chain[i + 1];
}
const DEVIL_CYCLE = 4;
const BONUS_KINDS = ['DLS', 'DWS', 'TLS', 'TWS'];
// Peer Pressure variants: how many rack tiles get highlighted each turn.
const PEER_PRESSURE_HIGHLIGHT = { 100: 4 };
const ROLLED = new Set([QUOTA, SHIFTING_SANDS, DROP_ZONE, FLAVOR_OF_THE_DAY, LETTER_OF_THE_LAW, ...Object.keys(PEER_PRESSURE_HIGHLIGHT).map(Number)]);

const GO_TIMEOUT_MS = 15000;
const STEP_IN_DRAWS = 5;

export class DrawbacksUnavailableError extends Error {}

async function postGo(path, body) {
  let response;
  try {
    response = await fetch(`${GO_SERVICE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GO_TIMEOUT_MS),
    });
  } catch (err) {
    throw new DrawbacksUnavailableError(`Go ${path} unreachable: ${err.message}`);
  }
  if (!response.ok) throw new DrawbacksUnavailableError(`Go ${path} HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}

const randomInt = (n) => crypto.randomInt(n);
const isLetter = (cell) => typeof cell === 'string';

// --- Setting up -------------------------------------------------------------

// A random 3x3 zone touching the board's edge (drawbacks.go rollClaustroZone).
function rollZone(holder) {
  const options = [];
  for (let r = 0; r <= 12; r++) for (let c = 0; c <= 12; c++) {
    if (r === 0 || r === 12 || c === 0 || c === 12) options.push({ row: r, col: c });
  }
  return { ...options[randomInt(options.length)], holder };
}

// Blast Door: n random squares, never the centre (drawbacks_dec.go
// rollMarkedSquares).
function rollMarked(n) {
  const all = [];
  for (let r = 0; r < 15; r++) for (let c = 0; c < 15; c++) if (r !== 7 || c !== 7) all.push([r, c]);
  for (let i = all.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all.slice(0, n);
}

// picks: { player, wally } - a forced drawback id for either side (the
// start screen's Testing picker), else random. Both sides draw
// independently, so they can get the same one.
// Drawbacks that can't face each other, whoever holds which (Kevin). Keep in
// step with whiffers/src/data/drawbacks.js.
const VERVAIN = 9;
const EXCLUDED_PAIRS = [
  [DIVINE_GIFT, BUDGET_SHORTAGE], [DIVINE_GIFT, BUDGET_SHORTAGE_REDUX],
  // Vervain (lose if they bingo) against someone who can't, or almost can't:
  // Hippo, Modesty, Short-handed, Megalophobia.
  ...[3, 15, 41, 58].map((id) => [VERVAIN, id]),
];
export const canFace = (a, b) => !EXCLUDED_PAIRS.some(([x, y]) => (a === x && b === y) || (a === y && b === x));

export function createDrawbackState(picks = {}) {
  const forced = { 1: picks.player, 2: picks.wally };
  const deal = (p) => (DRAWBACK_IDS.includes(forced[p]) ? forced[p] : DRAWBACK_IDS[randomInt(DRAWBACK_IDS.length)]);
  let ids = { 1: deal(1), 2: deal(2) };
  // Deal again until they can meet. Two forced ones never change: routes.js
  // refuses those.
  while (!canFace(ids[1], ids[2]) && !(ids[1] === forced[1] && ids[2] === forced[2])) ids = { 1: deal(1), 2: deal(2) };
  return {
    ids,
    zones: [1, 2].filter(p => ids[p] === MINEFIELD).map(rollZone),
    marked: Object.fromEntries([1, 2].filter(p => ids[p] === BLAST_DOOR).map(p => [p, rollMarked(BLAST_DOOR_SQUARES)])),
    giftPoints: { 1: 0, 2: 0 },
    rolls: {},
    loss: null,
    wallyHiddenPoints: 0,
    hiddenPoints: { 1: 0, 2: 0 },
    boardBeforeLastPlay: null,
    turnInfo: null,
  };
}

// The opening deal under the drawbacks, run once right after they're dealt:
// Short-handed's smaller rack, and Unusual's vowels.
export function applyOpeningDeal(state) {
  let next = applyRackSizes(state);
  for (const p of [1, 2]) {
    if (next.drawbacks.ids[p] !== UNUSUAL) continue;
    const { rack, changed } = unusualDraws(next.racks[p], [], []);
    next = { ...next, racks: { ...next.racks, [p]: alphabetizeRack(rack) }, drawbacks: { ...next.drawbacks, changed: { ...next.drawbacks.changed, [p]: changed } } };
  }
  return startTurnSquares(startTurnValues(next));
}

// Unusual: each drawn vowel (A E I O) becomes a U with UNUSUAL_CHANCE.
function unusualDraws(drawn, kept, changed) {
  const out = [...changed];
  const now = drawn.map((l) => {
    if (!'AEIO'.includes(l) || randomInt(1000) >= UNUSUAL_CHANCE * 1000) return l;
    out.push({ now: 'U', was: l });
    return 'U';
  });
  return { rack: [...kept, ...now], changed: out };
}

// Demotion: every kept tile drops a step; a tile that already changed keeps
// its original letter on record.
function demoteKept(kept, drawn, changed) {
  const pending = [...changed];
  const out = [];
  const now = kept.map((l) => {
    const next = DEMOTES_TO[l] ?? l;
    const i = pending.findIndex(c => c.now === l);
    const was = i === -1 ? l : pending.splice(i, 1)[0].was;
    if (next !== was) out.push({ now: next, was });
    return next;
  });
  return { rack: [...now, ...drawn], changed: out };
}

// Demotion / Unusual, after the holder's turn: the tiles they used leave
// the rack (a changed copy of a letter goes first - an exchanged one goes
// back to the bag as its original letter, a played one stays changed on the
// board), then Demotion drops the kept tiles and Unusual turns new vowels.
export function changeLetters(before, after) {
  const entry = after.history[after.history.length - 1];
  if (!entry || entry.stepIn || !['play', 'exchange', 'pass'].includes(entry.type)) return after;
  const p = entry.player;
  const id = after.drawbacks.ids[p];
  if (id !== DEMOTION && id !== UNUSUAL) return after;

  const used = entry.type === 'play' ? entry.placed.map(t => (t.isBlank ? '?' : t.letter)) : (entry.exchanged ?? []);
  const changed = [...(after.drawbacks.changed?.[p] ?? [])];
  const taken = [];
  for (const l of used) {
    const i = changed.findIndex(c => c.now === l);
    if (i !== -1) taken.push(changed.splice(i, 1)[0]);
  }
  let bag = after.bag;
  let playedChanged = after.drawbacks.playedChanged ?? [];
  if (entry.type === 'exchange' && taken.length) {
    bag = [...bag];
    for (const t of taken) bag[bag.lastIndexOf(t.now)] = t.was;
  }
  if (entry.type === 'play') playedChanged = [...playedChanged, ...taken];

  const kept = removeTilesByCount(before.racks[p], used);
  const drawn = removeTilesByCount(after.racks[p], kept);
  let result = { rack: after.racks[p], changed };
  if (id === DEMOTION && !after.ended) result = demoteKept(kept, drawn, changed);
  if (id === UNUSUAL) result = unusualDraws(drawn, kept, changed);
  return {
    ...after,
    bag,
    racks: { ...after.racks, [p]: alphabetizeRack(result.rack) },
    drawbacks: { ...after.drawbacks, changed: { ...after.drawbacks.changed, [p]: result.changed }, playedChanged },
  };
}

// --- Tile values (Regicide, Decay, Goose Egg) --------------------------------

const normalValue = (letter) => letterScores[letter] ?? 0;
const valuesOf = (d, p) => d.values?.[p] ?? { rack: [], board: {} };

// Each rack copy with its value for its holder.
function rackTiles(rack, overrides) {
  const pending = [...overrides];
  return rack.map((letter) => {
    const i = pending.findIndex(o => o.letter === letter);
    return { letter, value: i === -1 ? normalValue(letter) : pending.splice(i, 1)[0].value };
  });
}
const overridesOf = (tiles) => tiles.filter(t => t.value !== normalValue(t.letter)).map(t => ({ letter: t.letter, value: t.value }));

// The used letters leave the rack: a play uses the copies the player chose
// (values, in the letters' order), else each letter's highest-valued one; an
// exchange sends the lowest.
function takeTiles(tiles, letters, highest, values = []) {
  const left = [...tiles];
  const taken = [];
  for (const [n, letter] of letters.entries()) {
    let best = left.findIndex(t => t.letter === letter && t.value === values?.[n]);
    if (best === -1) left.forEach((t, i) => {
      if (t.letter === letter && (best === -1 || (highest ? t.value > left[best].value : t.value < left[best].value))) best = i;
    });
    if (best !== -1) taken.push(left.splice(best, 1)[0]);
  }
  return { left, taken };
}

// Which copies a play uses, by value, when the player tapped particular ones
// (Decay: two I's can be worth different points). null: nothing chosen, or
// not copies they hold - then it's the highest-valued ones.
function chooseCopies(state, p, tiles) {
  if (!VALUED.has(state.drawbacks.ids[p]) || !tiles.every(t => Number.isInteger(t.value))) return null;
  const pool = rackTiles(state.racks[p], valuesOf(state.drawbacks, p).rack);
  for (const t of tiles) {
    const i = pool.findIndex(x => x.letter === (t.isBlank ? '?' : t.letter) && x.value === t.value);
    if (i === -1) return null;
    pool.splice(i, 1);
  }
  return tiles.map(t => t.value);
}

function withValues(state, p, patch) {
  const d = state.drawbacks;
  return { ...state, drawbacks: { ...d, values: { ...d.values, [p]: { ...valuesOf(d, p), ...patch } } } };
}

// After every move: the mover's rack values follow their tiles (played ones
// keep their value on the board - except Decay's, which go back to normal
// once played; exchanged ones get their normal value back, except
// Regicide's), Regicide tiles in the bag are followed, and Decay takes a
// point off every tile its holder kept, below 0 too.
export function changeValues(before, after) {
  const entry = after.history[after.history.length - 1];
  if (!entry || entry.stepIn || !['play', 'exchange', 'pass'].includes(entry.type)) return after;
  const m = entry.player;
  const used = entry.type === 'play' ? entry.placed.map(t => (t.isBlank ? '?' : t.letter)) : (entry.exchanged ?? []);
  const keptLetters = removeTilesByCount(before.racks[m], used);
  const drawnLetters = removeTilesByCount(after.racks[m], keptLetters);
  const pushed = entry.type === 'exchange' ? used.length : 0;

  // Regicide tiles in the bag: drawn by this move (front of the bag), or
  // pushed further from the end by the tiles exchanged behind them.
  let next = after;
  const regicideBag = [];
  const zeroDraws = [];
  for (const mark of after.drawbacks.regicideBag ?? []) {
    if (before.bag.length - 1 - mark.fromEnd < drawnLetters.length) {
      // Drawn: still 0 for its holder; anyone else just has a normal tile.
      if (mark.holder === m) zeroDraws.push(mark.letter);
    } else {
      regicideBag.push({ ...mark, fromEnd: mark.fromEnd + pushed });
    }
  }

  const id = after.drawbacks.ids[m];
  if (id === REGICIDE || id === GOOSE_EGG) {
    // Their zeroes last one turn (2026-12-18 rework): at the end of it every
    // tile is back to normal, played ones included.
    next = withValues(next, m, { rack: overridesOf([]) });
  } else if (VALUED.has(id)) {
    const { left: kept, taken } = takeTiles(rackTiles(before.racks[m], valuesOf(after.drawbacks, m).rack), used, entry.type === 'play', entry.copyValues);
    if (entry.type === 'play') {
      const pending = [...taken];
      for (const t of entry.placed) {
        const i = pending.findIndex(x => x.letter === (t.isBlank ? '?' : t.letter));
        if (i === -1) continue;
        const { letter, value } = pending.splice(i, 1)[0];
        if (value === normalValue(letter) || t.isBlank || id === DECAY) continue;
        next = withValues(next, m, { board: { ...valuesOf(next.drawbacks, m).board, [`${t.row},${t.col}`]: value } });
      }
    }
    if (entry.type === 'exchange' && id === REGICIDE) {
      const slots = [...used];
      for (const t of taken) {
        if (t.value === normalValue(t.letter)) continue;
        const i = slots.lastIndexOf(t.letter);
        slots[i] = null;
        regicideBag.push({ holder: m, letter: t.letter, fromEnd: pushed - 1 - i });
      }
    }
    const keptNow = id === DECAY && !after.ended ? kept.map(t => ({ ...t, value: t.value - 1 })) : kept;
    const drawn = drawnLetters.map((letter) => {
      const i = zeroDraws.indexOf(letter);
      if (i === -1) return { letter, value: normalValue(letter) };
      zeroDraws.splice(i, 1);
      return { letter, value: 0 };
    });
    next = withValues(next, m, { rack: overridesOf([...keptNow, ...drawn]) });
  }
  return { ...next, drawbacks: { ...next.drawbacks, regicideBag } };
}

// At the start of a turn: Regicide zeroes the holder's highest-valued tile,
// Goose Egg 2 random ones - for that turn only (changeValues puts them back).
// Runs once per turn.
export function startTurnValues(state) {
  const d = state.drawbacks;
  const p = state.currentPlayer;
  const id = d.ids[p];
  if (state.ended || (id !== REGICIDE && id !== GOOSE_EGG) || d.valueTurn === state.history.length) return state;
  const tiles = rackTiles(state.racks[p], valuesOf(d, p).rack);
  const live = tiles.map((t, i) => i).filter(i => tiles[i].value > 0);
  let zero = [];
  if (id === REGICIDE && live.length) {
    // The highest-valued tile; a tie is broken at random.
    const top = Math.max(...live.map(i => tiles[i].value));
    const tied = live.filter(i => tiles[i].value === top);
    zero = [tied[randomInt(tied.length)]];
  }
  if (id === GOOSE_EGG) {
    for (let i = live.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [live[i], live[j]] = [live[j], live[i]];
    }
    zero = live.slice(0, GOOSE_EGGS);
  }
  for (const i of zero) tiles[i] = { ...tiles[i], value: 0 };
  const next = withValues(state, p, { rack: overridesOf(tiles) });
  return { ...next, drawbacks: { ...next.drawbacks, valueTurn: state.history.length } };
}

// What the player's tiles are worth, for Go to rescore every play with.
function valuesRequest(state, player) {
  const v = valuesOf(state.drawbacks, player);
  const board = Object.entries(v.board).map(([key, value]) => [...key.split(',').map(Number), value]);
  if (!VALUED.has(state.drawbacks.ids[player]) && board.length === 0) return {};
  return {
    rackValues: rackTiles(state.racks[player], v.rack),
    boardValues: board.length ? board : undefined,
  };
}

// Short-handed: that player's rack holds 6 - one tile of the opening deal
// goes back into the bag, and the engine refills to 6 from then on
// (state.rackSizes).
function applyRackSizes(state) {
  const sizes = {};
  const racks = { ...state.racks };
  const bag = [...state.bag];
  for (const p of [1, 2]) {
    if (state.drawbacks.ids[p] !== SHORT_HANDED) continue;
    sizes[p] = SHORT_HANDED_RACK;
    const rack = [...racks[p]];
    while (rack.length > SHORT_HANDED_RACK) bag.push(rack.splice(randomInt(rack.length), 1)[0]);
    racks[p] = rack;
  }
  return Object.keys(sizes).length ? { ...state, racks, bag, rackSizes: sizes } : state;
}

// This turn's rolls for whoever is to move (made once, then kept).
function ensureRolls(state) {
  const turnIndex = state.history.length;
  const id = state.drawbacks.ids[state.currentPlayer];
  if (state.drawbacks.rolls[turnIndex] || !ROLLED.has(id)) return state;
  const roll = {};
  if (id === QUOTA) {
    // Two different numbers, 1-7.
    const a = 1 + randomInt(7);
    const b = 1 + randomInt(6);
    roll.quota = [a, b >= a ? b + 1 : b];
  }
  if (id === DROP_ZONE) roll.quadrant = randomInt(4);
  if (id === FLAVOR_OF_THE_DAY) roll.flavor = BONUS_KINDS[randomInt(BONUS_KINDS.length)];
  // Letter Of The Law: A-Z, each 1 in 26 whatever's left in the bag.
  if (id === LETTER_OF_THE_LAW) roll.lawLetter = String.fromCharCode(65 + randomInt(26));
  if (PEER_PRESSURE_HIGHLIGHT[id]) {
    // Specific tiles from the rack as it stands at the start of the turn.
    const rack = [...state.racks[state.currentPlayer]];
    for (let i = rack.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [rack[i], rack[j]] = [rack[j], rack[i]];
    }
    roll.highlighted = rack.slice(0, PEER_PRESSURE_HIGHLIGHT[id]).join('');
  }
  if (id === SHIFTING_SANDS) {
    // A share of the empty squares, never the center star (drawbacks.go).
    const squares = [];
    let empty = 0;
    for (let r = 0; r < 15; r++) {
      for (let c = 0; c < 15; c++) {
        if (isLetter(state.board[r][c])) continue;
        empty += 1;
        if (!(r === 7 && c === 7)) squares.push([r, c]);
      }
    }
    for (let i = squares.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [squares[i], squares[j]] = [squares[j], squares[i]];
    }
    roll.blocked = squares.slice(0, Math.round(SHIFTING_SANDS_SHARE * empty));
  }
  return { ...state, drawbacks: { ...state.drawbacks, rolls: { ...state.drawbacks.rolls, [turnIndex]: roll } } };
}

// --- Talking to Go ----------------------------------------------------------

// The engine's history in Go's SimTurn shape. Wally's step-in opener is
// nobody's turn, so it goes as player 0 (every per-player rule skips it;
// "the last word on the board" rules still see it).
export function toSimTurns(history) {
  return history.filter(h => h.type !== 'resign').map((h) => ({
    player: h.stepIn ? 0 : h.player,
    type: h.type,
    word: h.words?.[0] ?? '',
    score: h.score,
    giftBonus: h.giftBonus ?? 0,
    direction: h.direction ?? '',
    tiles: h.simTiles ?? h.placed.map(t => ({ ...t, isNew: true })),
    rackBefore: h.rack ?? '',
    tilesExchanged: (h.exchanged ?? []).join(''),
    runningTotal: h.total,
    wordStarts: h.wordStarts ?? [],
  }));
}

function movesRequest(state, player, extra = {}) {
  const d = state.drawbacks;
  const roll = d.rolls[state.history.length] ?? {};
  return {
    board: buildBoardForRequest(state.board, state.blankTiles),
    rack: state.racks[player].join(''),
    lexicon: state.lexicon,
    poolSize: state.bag.length,
    drawbackId: d.ids[player],
    player,
    turns: toSimTurns(state.history),
    boardBeforeLastPlay: d.boardBeforeLastPlay ?? undefined,
    blockedSquares: roll.blocked ?? d.burned?.[player],
    quota: roll.quota,
    quadrant: roll.quadrant,
    flavor: roll.flavor,
    highlighted: roll.highlighted,
    lawLetter: roll.lawLetter,
    // Divine Gift is the opponent's drawback but changes this player's score.
    opponentDrawbackId: d.ids[player === 1 ? 2 : 1],
    mustObeyDevil: d.ids[player] === DEVIL && devilTurnsLeft(state.history, player) === 0,
    ...valuesRequest(state, player),
    ...extra,
  };
}

// Devil On Your Shoulder: how many more of the player's turns until the
// devil must be obeyed - 0 means this one. Every play takes one off; playing
// the devil's move (entries flagged obeyedDevil) adds DEVIL_CYCLE back, so
// obeying on the due turn starts a fresh cycle and obeying early banks the
// turns that were left (Kevin, 2026-12-18). Exchanging or passing doesn't
// touch the count, so a due turn stays due. Same count as simulate.go's devilLeft.
export function devilTurnsLeft(history, player) {
  let left = DEVIL_CYCLE - 1;
  for (const h of history) {
    if (h.player !== player || h.stepIn || h.type !== 'play') continue;
    left = Math.max(0, left - 1 + (h.obeyedDevil ? DEVIL_CYCLE : 0));
  }
  return left;
}

// A play's new tiles as a comparable key (Devil: did they play its move?).
const placedKey = (tiles) => tiles.filter(t => t.isNew !== false)
  .map(t => `${t.row},${t.col},${String(t.letter).toUpperCase()},${!!t.isBlank}`).sort().join(';');

// The history fields every drawback play carries, from Go's judged move.
function playExtra(move) {
  return { simTiles: move.tiles, direction: move.direction, wordStarts: move.wordStarts ?? [], fullScore: move.fullScore };
}

// Divine Gift (the opponent's): the play really scores giftBonus more, kept
// from the player until the game ends - added to the score here, and noted
// on the history entry (giftBonus, giftAfter: the player's gift so far) and
// in giftPoints for view.js to take back off.
function withGift(scored, move) {
  if (!move.giftBonus || scored.extra.ghosted) return scored;
  return { score: scored.score + move.giftBonus, extra: { ...scored.extra, giftBonus: move.giftBonus } };
}

function noteGift(next, player) {
  const last = next.history[next.history.length - 1];
  if (!last?.giftBonus) return next;
  const giftPoints = { 1: 0, 2: 0, ...next.drawbacks.giftPoints };
  giftPoints[player] += last.giftBonus;
  const history = [...next.history];
  history[history.length - 1] = { ...last, giftAfter: giftPoints[player] };
  return { ...next, history, drawbacks: { ...next.drawbacks, giftPoints } };
}

// Ghostly Presence: once a play is chosen, a chance it scores 0 - rolled
// after the move, so nobody can plan around it. Returns the play's score
// and history extras.
function ghostly(state, player, move) {
  if (state.drawbacks.ids[player] !== GHOSTLY_PRESENCE || crypto.randomInt(1000) >= GHOST_CHANCE * 1000) {
    return { score: move.score, extra: playExtra(move) };
  }
  return { score: 0, extra: { ...playExtra(move), ghosted: true } };
}

// --- The human's turn -------------------------------------------------------

// Before the human moves: this turn's rolls, and what the panel shows (how
// many plays fit, whether exchanging is allowed, whether a "must" bites,
// I'll Take That's opened squares). Never throws - a Go hiccup just leaves
// the panel without it.
// `player`: the person to move (1 in bot games; either seat in multiplayer).
export async function prepareHumanTurn(state, player = 1) {
  if (state.mode !== 'drawbacks' || state.ended || state.currentPlayer !== player) return state;
  let next = ensureRolls(state);
  try {
    next = await rollFoxblock(next);
    const info = await postGo('/drawback-moves', movesRequest(next, player, { limit: 0 }));
    return {
      ...next,
      drawbacks: {
        ...next.drawbacks,
        turnInfo: {
          player,
          turnIndex: next.history.length,
          playableCount: info.playableCount,
          canExchange: info.canExchange,
          forced: info.forced ?? null,
          opened: info.opened ?? [],
          ...(next.drawbacks.ids[player] === RESTLESSNESS && info.timers ? { timers: info.timers } : {}),
          ...(next.drawbacks.ids[player] === DEVIL && info.devil ? {
            devil: { word: info.devil.word, startPosition: info.devil.startPosition, score: info.devil.score, tiles: info.devil.tiles.filter(t => t.isNew) },
            devilTurnsLeft: devilTurnsLeft(next.history, player),
          } : {}),
        },
      },
    };
  } catch (err) {
    console.error('Drawback turn info failed:', err.message);
    return next;
  }
}

// The human's word play: the engine's own checks first (rack, placement,
// dictionary), then the drawback. Throws MoveError when either refuses.
export async function applyHumanDrawbackPlay(state, tiles, isValidWord, player = 1) {
  applyHumanPlay(state, tiles, isValidWord, { player }); // throws on an illegal play
  const ready = ensureRolls(state);
  const copyValues = chooseCopies(ready, player, tiles);
  const judged = await postGo('/drawback-moves', movesRequest(ready, player, {
    proposed: tiles.map(t => ({ row: t.row, col: t.col, letter: t.letter, isBlank: !!t.isBlank })),
    ...(copyValues ? { proposedValues: tiles.map((t, i) => [t.row, t.col, copyValues[i]]) } : {}),
  }));
  if (!judged.proposedAllowed || !judged.proposed) {
    throw new MoveError('invalid_move', judged.proposedReason || "Your drawback doesn't allow that move");
  }
  const blown = blowUp(ready, player, tiles, judged.proposed.word);
  if (blown) return blown;
  const scored = withGift(ghostly(ready, player, judged.proposed), judged.proposed);
  if (judged.devil && placedKey(judged.devil.tiles) === placedKey(judged.proposed.tiles)) scored.extra.obeyedDevil = true;
  // For changeValues. Never sent to either player (view.js lists what is).
  if (copyValues) scored.extra.copyValues = copyValues;
  const next = noteGift(applyHumanPlay(ready, tiles, isValidWord, { ...scored, player }), player);
  // Only multiplayer hides a person's score cut (from the other person).
  return ready.multiplayer ? hideScoreCut(next, player, judged.proposed, scored) : next;
}

// Any exchange is allowed under every drawback (so is a pass) - no check.
export async function applyHumanDrawbackExchange(state, letters, player = 1) {
  return applyExchange(ensureRolls(state), player, letters);
}

// A score cut that would give the player's drawback away (HIDDEN_SCORE_CUTS)
// is kept from their opponent until the game ends: the points go on
// hiddenPoints[player] (and wallyHiddenPoints for Wally), and the history
// entry records the running hidden total (hiddenAfter) for view.js.
export function hideScoreCut(next, player, move, scored) {
  const d = next.drawbacks;
  const hidden = (move.fullScore ?? move.score) - scored.score;
  if (hidden <= 0 || !HIDDEN_SCORE_CUTS.has(d.ids[player])) return next;
  const isWally = !next.multiplayer && player === 2;
  const hiddenPoints = { 1: 0, 2: 0, ...d.hiddenPoints };
  hiddenPoints[player] += hidden;
  const wallyHiddenPoints = isWally ? d.wallyHiddenPoints + hidden : d.wallyHiddenPoints;
  const history = [...next.history];
  history[history.length - 1] = { ...history[history.length - 1], hiddenAfter: isWally ? wallyHiddenPoints : hiddenPoints[player] };
  return { ...next, history, drawbacks: { ...d, hiddenPoints, wallyHiddenPoints } };
}

// --- The bot's turn ---------------------------------------------------------

// Wally plays the best move his drawback allows (avoiding his own lose rule
// when he can, and never playing in his own Minefield zone), or passes when
// nothing fits. Your zone is not his to know about.
export async function runDrawbackBotTurn(state) {
  const ready = await rollFoxblock(ensureRolls(state));
  const d = ready.drawbacks;
  const data = await postGo('/drawback-moves', movesRequest(ready, 2, {
    forBot: true, limit: 5, zones: d.zones.filter(z => z.holder === 2),
  }));
  for (const move of data.moves ?? []) {
    try {
      if (move.isExchange) return applyExchange(ready, 2, move.exchangeTiles.split(''));
      const placed = (move.tiles ?? []).filter(t => t.isNew).map(t => ({ ...t, letter: String(t.letter).toUpperCase() }));
      const blown = blowUp(ready, 2, placed, move.word);
      if (blown) return blown;
      const scored = withGift(ghostly(ready, 2, move), move);
      if (data.devil && placedKey(data.devil.tiles) === placedKey(move.tiles)) scored.extra.obeyedDevil = true;
      // A drawback that cuts his score (Nerf War, Can I Buy a Vowel, Ghostly
      // Presence) would give it away, so his board shows the normal score
      // until the game ends.
      return hideScoreCut(noteGift(applyBotMove(ready, move, scored), 2), 2, move, scored);
    } catch (err) {
      if (!(err instanceof MoveError)) throw err;
      console.error('Drawback bot candidate rejected by engine:', err.reason);
    }
  }
  return applyPass(ready, 2);
}

// --- After every move -------------------------------------------------------

const lossFrom = (losses) => {
  if (losses.length === 0) return null;
  if (losses.length === 1) return losses[0];
  return { both: true, reason: losses.map(l => l.reason).join('; ') };
};

// Minefield: whoever holds a zone loses when a tile is placed in it, by
// either player (Kevin, 2026-12-31).
export function minefieldLosses(zones, entry) {
  if (entry.type !== 'play') return [];
  const inside = (z) => entry.placed.some(t => t.row >= z.row && t.row < z.row + 3 && t.col >= z.col && t.col < z.col + 3);
  return zones.filter(inside).map(z => ({ player: z.holder, reason: 'Minefield: a tile was placed in the zone' }));
}

// Runs after each move (`before` -> `after`): remembers the board for I'll
// Take That, checks both players' lose conditions (and the end-of-game ones
// when the game just ended), and lets Wally step in after an empty-board
// six-pass. One breaker loses (scored 0); two at once cancel out.
export async function afterDrawbackMove(before, after) {
  if (after.mode !== 'drawbacks') return after;
  let next = changeValues(before, changeLetters(before, after));
  const entry = next.history[next.history.length - 1];
  if (entry?.type === 'play' && !entry.stepIn) {
    next = { ...next, drawbacks: { ...next.drawbacks, boardBeforeLastPlay: buildBoardForRequest(before.board, before.blankTiles) } };
  }
  const d = next.drawbacks;
  const ids = [d.ids[1], d.ids[2]];

  if (entry && entry.type !== 'resign' && !entry.stepIn && !d.loss) {
    let loss = null;
    const mined = minefieldLosses(d.zones, entry);
    const live = await postGo('/drawback-loss', {
      drawbackIds: ids,
      turns: toSimTurns(next.history),
      poolSizeBefore: before.bag.length,
      gameEnding: next.ended,
    });
    loss = lossFrom([...mined, ...(live.losses ?? [])]);
    if (!loss && next.ended && next.endReason !== 'resigned') {
      const result = await postGo('/drawback-loss', { drawbackIds: ids, turns: toSimTurns(next.history), atGameEnd: true });
      loss = lossFrom(result.losses ?? []);
    }
    if (loss) {
      if (loss.both) {
        next = { ...(next.ended ? next : finalizeNow(next, 'bothDrawbackLoss')) };
      } else {
        next = finalizeDrawbackLoss(next, loss.player);
      }
      next = { ...next, drawbacks: { ...next.drawbacks, loss } };
    }
  }

  if (next.ended && !next.drawbacks.endPenalties && next.endReason !== 'drawbackLoss' && next.endReason !== 'resigned') {
    next = applyEndPenalties(next);
  }
  if (next.stepInPending && !next.ended) next = await stepIn(next);
  return startTurnSquares(startTurnValues(next));
}

// --- Squares (Scorched Earth, Demolition Derby, Foxblock) ---------------------

function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// n more random empty squares, never the centre (the opening play has to
// cover it). Same as drawbacks_jan.go markEmptySquares.
function addEmptySquares(board, squares, n) {
  const taken = new Set(squares.map(String));
  const free = [];
  for (let r = 0; r < 15; r++) for (let c = 0; c < 15; c++) {
    if (!(r === 7 && c === 7) && !isLetter(board[r][c]) && !taken.has(`${r},${c}`)) free.push([r, c]);
  }
  return [...squares, ...shuffled(free).slice(0, n)];
}

// At the start of a holder's turn: Scorched Earth marks 2 more squares (once
// the opponent has had a turn), Demolition Derby hides another bomb. Bombs
// the opponent has covered are gone. Runs once per turn.
export function startTurnSquares(state) {
  let d = state.drawbacks;
  if (d.bombs) {
    const bombs = {};
    for (const [p, list] of Object.entries(d.bombs)) bombs[p] = list.filter(([r, c]) => !isLetter(state.board[r][c]));
    d = { ...d, bombs };
  }
  const p = state.currentPlayer;
  const turn = state.history.length;
  if (!state.ended && d.squareTurn !== turn) {
    if (d.ids[p] === SCORCHED_EARTH) {
      const last = state.history.findLast(h => !h.stepIn);
      if (last && last.player !== p) d = { ...d, squareTurn: turn, burned: { ...d.burned, [p]: addEmptySquares(state.board, d.burned?.[p] ?? [], SCORCHED_SQUARES) } };
    }
    if (d.ids[p] === DEMOLITION_DERBY) {
      d = { ...d, squareTurn: turn, bombs: { ...d.bombs, [p]: addEmptySquares(state.board, d.bombs?.[p] ?? [], 1) } };
    }
  }
  return d === state.drawbacks ? state : { ...state, drawbacks: d };
}

// Demolition Derby: a play that lands on one of its holder's bombs is blown
// up - the turn is an exchange of its tiles instead (the opponent just sees
// an exchange), whatever's left in the bag. null when it hits nothing.
export function blowUp(state, player, tiles, word) {
  const bombs = state.drawbacks.bombs?.[player] ?? [];
  const on = ([r, c]) => tiles.some(t => t.row === r && t.col === c);
  const hit = bombs.filter(on);
  if (state.drawbacks.ids[player] !== DEMOLITION_DERBY || !hit.length) return null;
  const letters = tiles.map(t => (t.isBlank ? '?' : t.letter));
  const next = structuredClone(state);
  // Too few left to swap: the tiles go in first, and you may draw them back.
  const enough = next.bag.length >= letters.length;
  if (!enough) next.bag = shuffled([...next.bag, ...letters]);
  const drawn = next.bag.splice(0, letters.length);
  if (enough) next.bag.push(...letters);
  next.racks[player] = alphabetizeRack([...removeTilesByCount(state.racks[player], letters), ...drawn]);
  next.drawbacks.bombs = { ...next.drawbacks.bombs, [player]: bombs.filter(b => !on(b)) };
  next.history.push({
    player,
    type: 'exchange',
    placed: [],
    words: [],
    score: 0,
    total: next.scores[player],
    rack: state.racks[player].join(''),
    exchanged: letters,
    blownUp: { word, squares: hit },
  });
  return afterScorelessTurn(next, player);
}

// Foxblock: this turn's squares - where the top play of a random rack from
// the unseen tiles (the bag and the opponent's rack) would put its tiles,
// less the centre. Kept with the turn's other rolls. On your own turn, if Go
// can't be reached, nothing is blocked (prepareHumanTurn).
async function rollFoxblock(state) {
  const p = state.currentPlayer;
  const turnIndex = state.history.length;
  if (state.ended || state.drawbacks.ids[p] !== FOXBLOCK || state.drawbacks.rolls[turnIndex]) return state;
  const unseen = [...state.bag, ...state.racks[p === 1 ? 2 : 1]];
  const data = await postGo('/generate-moves', {
    board: buildBoardForRequest(state.board, state.blankTiles),
    rack: shuffled(unseen).slice(0, 7).join(''),
    // Under 7: word plays only, no exchanges.
    topN: 1, poolSize: Math.min(6, state.bag.length), lexicon: state.lexicon,
  });
  const play = (data.moves ?? []).find(m => !m.isExchange && m.tiles?.length > 0);
  const blocked = (play?.tiles ?? []).filter(t => t.isNew && !(t.row === 7 && t.col === 7)).map(t => [t.row, t.col]);
  return { ...state, drawbacks: { ...state.drawbacks, rolls: { ...state.drawbacks.rolls, [turnIndex]: { blocked } } } };
}

// Chromophobia / Blast Door: what the holder loses once the game is over -
// per bonus square (Chromophobia) or marked square (Blast Door) still
// uncovered, whoever could have covered it. Same as drawbacks_dec.go
// endPenalty.
export function endPenaltyOf(state, player) {
  const id = state.drawbacks.ids[player];
  const empty = (r, c) => !isLetter(state.board[r][c]);
  if (id === CHROMOPHOBIA) {
    let n = 0;
    for (let r = 0; r < 15; r++) for (let c = 0; c < 15; c++) if (empty(r, c) && PREMIUM_GRID[r][c] > 0) n++;
    return n * CHROMOPHOBIA_COST;
  }
  if (id === BLAST_DOOR) {
    return (state.drawbacks.marked?.[player] ?? []).filter(([r, c]) => empty(r, c)).length * BLAST_DOOR_COST;
  }
  return 0;
}

function applyEndPenalties(state) {
  const endPenalties = { 1: endPenaltyOf(state, 1), 2: endPenaltyOf(state, 2) };
  const next = { ...state, drawbacks: { ...state.drawbacks, endPenalties } };
  if (!endPenalties[1] && !endPenalties[2]) return next;
  const scores = { 1: state.scores[1] - endPenalties[1], 2: state.scores[2] - endPenalties[2] };
  const player1Score = state.final.player1Score - endPenalties[1];
  const player2Score = state.final.player2Score - endPenalties[2];
  const winner = player1Score === player2Score ? 'draw' : player1Score > player2Score ? 'player' : 'bot';
  return { ...next, scores, final: { ...state.final, player1Score, player2Score, winner } };
}

// Wally steps in: neither drawback could open, and six scoreless turns
// passed on an empty board. He draws 7 random tiles from the bag, puts the
// best word they make on the centre for nobody's points, and play carries on
// with the next player (already set by the engine).
async function stepIn(state) {
  for (let i = 0; i < STEP_IN_DRAWS; i++) {
    const bag = state.bag.map((letter, index) => ({ letter, index })).filter(t => t.letter !== '?');
    const drawn = [];
    while (drawn.length < 7 && bag.length) drawn.push(bag.splice(randomInt(bag.length), 1)[0]);
    let data;
    try {
      data = await postGo('/generate-moves', {
        board: buildBoardForRequest(state.board, state.blankTiles),
        rack: drawn.map(t => t.letter).join(''), topN: 1, poolSize: state.bag.length, lexicon: state.lexicon,
      });
    } catch (err) {
      console.error('Step-in failed:', err.message);
      break;
    }
    const play = (data.moves ?? []).find(m => !m.isExchange && m.tiles?.length > 0);
    if (!play) continue;
    const placed = play.tiles.filter(t => t.isNew).map(t => ({ row: t.row, col: t.col, letter: String(t.letter).toUpperCase(), isBlank: false }));
    const board = structuredClone(state.board);
    const bagLeft = [...state.bag];
    for (const t of placed) {
      board[t.row][t.col] = t.letter;
      bagLeft.splice(bagLeft.indexOf(t.letter), 1);
    }
    const word = placed.map(t => t.letter).join('');
    return {
      ...state,
      board,
      bag: bagLeft,
      scorelessRun: 0,
      stepInPending: false,
      history: [...state.history, {
        player: 2, type: 'play', stepIn: true, placed, words: [word], score: 0, total: state.scores[2], rack: '',
        simTiles: play.tiles.map(t => ({ ...t, letter: String(t.letter).toUpperCase(), isBlank: false })),
        direction: play.direction ?? (placed.length > 1 && placed[0].row === placed[1].row ? 'right' : 'down'),
      }],
    };
  }
  return finalizeNow({ ...state, stepInPending: false }, 'sixScoreless');
}
