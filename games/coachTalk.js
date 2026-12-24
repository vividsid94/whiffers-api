// Everything Wally says in a Coach game (whiffers/COACH_PLAN.md, "Mulligans").
//
// TO CHANGE HIS WORDS, edit LINES below and nothing else. Each line is a
// list: he picks a different one from turn to turn, so add as many as you
// like. Names in {braces} are filled in; what each one is, is on its line.
//
// The rules under LINES decide which line fits. They follow what the move
// generator measured (Go coach_grade.go, CoachWhy): points now, what the
// opponent scores back, what you score next, and the tiles left.

export const LINES = {
  // --- When he stops you. Free, so only about YOUR move. ---
  stop: {
    bingo: ["There's a lot more in this rack.", 'This rack can do much better.'],
    biggerBingo: ['Nice bingo. Look again, though.'],
    pass: ["Don't pass here."],
    trade: ["Don't trade here."], //                               there's something to play
    tradeOthers: ["That's not what I'd trade."],
    didntNeed: ["You didn't need the {tile}."], //                 {tile}: S or blank
    smallGain: ['That {tile} only got you {points}.'], //          {points}: "3 more points"
    opens: ['That opens {lane} for them.', "You've opened up {lane}."], // {lane}: "the right side", "row 5"
    givesBack: ['That gives them too much back.'],
    stuckQ: ["You're stuck with the Q."],
    brokeRack: ['You broke up a good rack.', 'That rack was close to a bingo.'],
    holding: ["You're still holding the {tiles}."], //             {tiles}: "V", "V and W"
    doubles: ["You're keeping {count} {tile}s."], //               {count}: two
    noVowels: ['No vowels left.'],
    consonants: ["That's a lot of consonants to keep."],
    vowels: ['Too many vowels left.'],
    awkward: ['What you keep is hard to use next turn.'],
    muchMore: ["There's a lot more on this board."],
    more: ['You can score more than that.', 'You can do better than {score}.'], // {score}: your move's
    endgame: ['That one could cost you the game.'],
  },

  // --- The hint a mulligan buys. ---
  hint: {
    bingo: ["There's a bingo here."],
    betterBingo: ["There's a better bingo."],
    ending: ['Look for -{end}.'], //                               {end}: TION
    beginning: ['It starts with {start}-.'], //                    {start}: OUT
    through: ['It goes through the {tile}.'],
    firstLetter: ['It starts with {aTile}.'], //                   {aTile}: "an A"
    trade: ['Would you trade here?'],
    rightTiles: ['Right tiles, wrong spot.'],
    saveBlank: ['Save the blank.'],
    holdOn: ['Hang on to the {tile}.'],
    findSpot: ['Find a spot for the {tile}.'], //                  a tile you're stuck with
    scoreWith: ['Score with the {tile}.'],
    oneTile: ['One tile is plenty.'],
    twoTiles: ['Two tiles is plenty.'],
    playMore: ['Play off more tiles.'],
    tryKeep: ['Try to keep the {tiles}.'], //                      {tiles}: "A", "A and E"
    keep: ['Keep {tiles}.'], //                                    {tiles}: "E, O, S and U"
    close: ['Keep {lane} closed.'],
    lessToUse: ['Give them less to work with.'],
    longer: ["There's a longer word."],
    betterSpot: ['Look for a better spot.'],
    goOut: ['You can play all your tiles.'],
    onBoard: ["There's a good play on the board."],
    row: ['Look along this row.'], //                              it's lit up on the board
    column: ['Look down this column.'],
    startsHere: ['It starts here.'], //                            its first tile is shown
    tradeThese: ['Trade these.'], //                               ticked on your rack
  },

  // --- At the end, about each mistake. {yours} and {best} are the words. ---
  end: {
    trade: 'Trade {letters} and keep {keep}.',
    tradeAll: 'Trade them all.',
    pass: 'Passing was better.',
    winsGame: '{best} wins the game. {yours} loses it.',
    savesGame: '{best} was the way to save the game.',
    bingo: '{best} was a bingo for {score}.',
    betterBingo: '{best} scores {more} more.',
    kept: '{best} keeps the {tile}{andScore}.', //                 {andScore}: " and scores 5 more"
    opened: '{yours} gave them about {points} more points on {lane}.',
    gaveBack: '{yours} gave them about {points} more points back.',
    bingoChance: "{best} keeps {keep}. You'd bingo next turn {after}% of the time, not {before}%.",
    leave: '{best} keeps {keep}, which plays better next turn.',
    nextTurn: '{best} sets up a better next turn.',
    scores: '{best} scores {more} more.',
    overall: '{best} was stronger.',
  },

  // --- His word on the whole game. ---
  recap: {
    clean: ['I had nothing to add.', 'No big mistakes. Well played.'],
    allFixed: ['Good use of your mulligans.'],
    remember: ['Remember {best}.'],
    rememberTrade: ["Don't be afraid to trade."],
    // The same thing went wrong most of the time.
    often: {
      bingo: 'Look for the bingo first.',
      keep: 'Watch what you keep.',
      tile: 'Make your S and blanks count.',
      reply: 'Watch what you leave open.',
      score: 'Look around for more points.',
    },
  },
};

// A Coach line for each reason, and how sure we have to be.
const LEAVE_BINGO_DROP = 0.2; // bingo chance lost next turn before "You broke up a good rack"
const LANE_SHARE = 0.6; // of what you gave back, in one lane, before he names it
const LANE_POINTS = 4;
const MUCH_MORE = 20; // points
const HEAVY = 'QJZXVWK';
const VALUES = { A: 1, B: 3, C: 3, D: 2, E: 1, F: 4, G: 2, H: 4, I: 1, J: 8, K: 5, L: 1, M: 3, N: 1, O: 1, P: 3, Q: 10, R: 1, S: 1, T: 1, U: 1, V: 4, W: 4, X: 8, Y: 4, Z: 10 };

const fill = (line, words = {}) => line.replace(/\{(\w+)\}/g, (_, k) => words[k] ?? '');
const say = (list, turn, words) => fill(list[Math.floor(turn / 2) % list.length], words);
const count = (letters, l) => [...letters].filter((x) => x === l).length;
const vowels = (letters) => [...letters].filter((l) => 'AEIOU'.includes(l)).length;
const name = (l) => (l === '?' ? 'blank' : l);
const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
// "A, E and the blank"
const tileList = (letters) => list([...letters].sort((a, b) => (a === '?') - (b === '?') || a.localeCompare(b)).map((l) => (l === '?' ? 'the blank' : l)));
const aTile = (l) => `${/[AEFHILMNORSX]/.test(l) ? 'an' : 'a'} ${l}`;
const laneName = (i) => ({ 0: 'the top row', 14: 'the bottom row', 15: 'the left side', 29: 'the right side' })[i]
  ?? (i < 15 ? `row ${i + 1}` : `column ${String.fromCharCode(65 + i - 15)}`);
const placed = (m) => (m.tiles ?? []).filter((t) => t.isNew);
const rackLetter = (t) => (t.isBlank ? '?' : t.letter);
const spent = (m) => placed(m).map(rackLetter).sort().join('');

// What went wrong. yours / best: compact moves (coach.js) with `leave`.
// why: Go's CoachWhy, or null (an endgame). Returns { kind, ... } where kind is bingo |
// tile | reply | keep | score | trade | play | endgame.
export function reasonFor({ yours, best, why, endgame }) {
  if (endgame) return { kind: 'endgame' };
  if (best.type !== 'play') return { kind: 'trade' };
  if (best.isBingo && !yours.isBingo) return { kind: 'bingo' };
  if (yours.type !== 'play') return { kind: 'play' };
  const more = best.score - yours.score;
  const reply = why ? why.played.reply - why.best.reply : 0;
  const keep = why ? why.best.next - why.played.next + why.best.leaves - why.played.leaves : 0;
  // A blank or an S spent where the better move holds on to it.
  const usedUp = (l) => count(spent(yours), l) > count(spent(best), l) && count(best.leave, l) > count(yours.leave, l);
  const wasted = ['?', 'S'].find(usedUp);
  const top = Math.max(more, reply, keep);
  if (wasted && (wasted === '?' || keep === top)) return { kind: 'tile', tile: wasted, more };
  // Only what's clear of the noise.
  if (why && reply === top && reply > 2 * why.replyErr) {
    const [gain, lane] = why.laneGain.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0])[0];
    return { kind: 'reply', points: reply, lane: gain >= LANE_POINTS && gain >= LANE_SHARE * reply ? lane : null };
  }
  if (why && keep === top && keep > 2 * why.nextErr) {
    return { kind: 'keep', before: why.played.nextBingo, after: why.best.nextBingo };
  }
  return { kind: 'score', more };
}

// When he stops you: what's wrong with your move. Never blames something the
// better move does too, and never gives that move away.
export function stopLine({ yours, best, reason, turn }) {
  const S = LINES.stop;
  if (reason.kind === 'endgame') return say(S.endgame, turn);
  if (yours.type === 'pass') return say(S.pass, turn);
  if (yours.type === 'exchange') return say(best.type === 'exchange' ? S.tradeOthers : S.trade, turn);
  if (reason.kind === 'bingo') return say(S.bingo, turn);
  if (yours.isBingo && best.isBingo && reason.kind === 'score') return say(S.biggerBingo, turn);
  if (reason.kind === 'tile') {
    const gained = -reason.more;
    return gained <= 0 ? say(S.didntNeed, turn, { tile: name(reason.tile) })
      : say(S.smallGain, turn, { tile: name(reason.tile), points: `${gained} more point${gained === 1 ? '' : 's'}` });
  }
  if (reason.kind === 'reply') return reason.lane == null ? say(S.givesBack, turn) : say(S.opens, turn, { lane: laneName(reason.lane) });
  if (reason.kind === 'score') return reason.more >= MUCH_MORE ? say(S.muchMore, turn) : say(S.more, turn, { score: yours.score });
  // What you keep (also when trading is best).
  const mine = yours.leave;
  const theirs = best.leave;
  if (mine.includes('Q') && !/[U?]/.test(mine) && !theirs.includes('Q')) return say(S.stuckQ, turn);
  if (reason.after - reason.before >= LEAVE_BINGO_DROP) return say(S.brokeRack, turn);
  const heavy = [...new Set(mine)].filter((l) => HEAVY.includes(l) && !theirs.includes(l));
  if (heavy.length) return say(S.holding, turn, { tiles: list(heavy) });
  const double = [...new Set(mine)].find((l) => l !== '?' && count(mine, l) >= 2 && count(mine, l) > count(theirs, l));
  if (double) return say(S.doubles, turn, { count: ['', '', 'two', 'three', 'four'][count(mine, double)] ?? 'too many', tile: double });
  const cons = (l) => l.replace(/\?/g, '').length - vowels(l);
  if (mine.length >= 3 && !vowels(mine) && !mine.includes('?') && vowels(theirs)) return say(S.noVowels, turn);
  if (cons(mine) >= 4 && cons(mine) > cons(theirs)) return say(S.consonants, turn);
  if (mine.length >= 3 && vowels(mine) >= mine.length - 1 && vowels(theirs) < vowels(mine)) return say(S.vowels, turn);
  return say(S.awkward, turn);
}

const ENDINGS = /(TION|IEST|ABLE|MENT|NESS|ANCE|ENCE|LESS|ING|IER|ERS|EST|ATE|INE|IUM|ISM|IST|OUS|IVE|URE|AGE|FUL|ISH|IZE|ITY)$/;
const BEGINNINGS = /^(OVER|OUT|DIS|MIS|NON|PRE|UN|RE)/;
const isDown = (best) => best.tiles.length > 1 && best.tiles[0].col === best.tiles[1].col;

// The hints towards the better move, one per mulligan spent this turn: an
// idea, a sharper one with its row or column lit up, then its first tile.
// Each is { line, lane?: { down, index }, tile?, trade? }.
export function hintsFor({ yours, best, reason, turn }) {
  const H = LINES.hint;
  const h = (key, words) => ({ line: say(H[key], turn, words) });
  if (best.type === 'pass') return [h('trade')];
  if (best.type === 'exchange') {
    return [
      ...(yours.type === 'exchange' ? [] : [h('trade')]),
      ...(best.leave ? [h('keep', { tiles: tileList(best.leave) })] : []),
      { ...h('tradeThese'), trade: best.letters },
    ];
  }
  const down = isDown(best);
  const first = best.tiles[0];
  const lane = { down, index: down ? first.col : first.row };
  const start = placed(best)[0];
  const showStart = { ...h('startsHere'), lane, tile: { row: start.row, col: start.col, letter: start.letter, isBlank: !!start.isBlank } };
  const mine = placed(yours);
  const theirs = placed(best);
  const keep = best.leave ? [h('keep', { tiles: tileList(best.leave) })] : [];
  const gained = [...new Set(best.leave)].filter((l) => count(best.leave, l) > count(yours.leave ?? '', l));
  // A big tile the better move plays and yours doesn't.
  const big = theirs.map(rackLetter).filter((l) => l !== '?' && VALUES[l] >= 4 && !spent(yours).includes(l)).sort((a, b) => VALUES[b] - VALUES[a])[0];
  let ideas;
  if (reason.kind === 'endgame') ideas = [!best.leave ? h('goOut') : big ? h('scoreWith', { tile: big }) : h('betterSpot')];
  else if (best.isBingo) {
    const through = best.tiles.filter((t) => !t.isNew);
    const [end, begin] = [ENDINGS.exec(best.word)?.[1], BEGINNINGS.exec(best.word)?.[1]];
    ideas = [yours.isBingo ? h('betterBingo') : h('bingo'),
      end ? h('ending', { end }) : through.length === 1 ? h('through', { tile: through[0].letter })
        : begin ? h('beginning', { start: begin }) : h('firstLetter', { aTile: aTile(best.word[0]) })];
  } else if (yours.type !== 'play') ideas = big ? [h('scoreWith', { tile: big })] : [h('onBoard')];
  else if (spent(yours) === spent(best)) ideas = [h('rightTiles')];
  else if (reason.kind === 'tile') ideas = [reason.tile === '?' ? h('saveBlank') : h('holdOn', { tile: reason.tile }), ...keep];
  else if (reason.kind === 'reply') ideas = [reason.lane == null ? h('lessToUse') : h('close', { lane: laneName(reason.lane) })];
  else if (reason.kind === 'keep') {
    ideas = [
      big ? h('findSpot', { tile: big })
        : theirs.length < mine.length && theirs.length <= 2 ? h(theirs.length === 1 ? 'oneTile' : 'twoTiles')
          : theirs.length > mine.length ? h('playMore')
            : gained.length && gained.length <= 2 ? h('tryKeep', { tiles: list(gained.map(name)) }) : null,
      ...keep,
      h('betterSpot'), // nothing to say about what you keep
    ].filter(Boolean);
  } else ideas = [big ? h('scoreWith', { tile: big }) : theirs.length > mine.length ? h('longer') : h('betterSpot')];
  return [ideas[0], { ...(ideas[1] ?? h(down ? 'column' : 'row')), lane }, showStart];
}

const pct = (p) => Math.round(100 * p);

// After the game: why the better move was better.
export function endLine({ yours, best, reason, lost }) {
  const E = LINES.end;
  const mine = yours.type === 'play' ? yours.word : yours.type === 'pass' ? 'Passing' : 'Trading';
  const words = { yours: mine, best: best.word, score: best.score, more: best.score - (yours.score ?? 0), keep: tileList(best.leave ?? '') };
  if (best.type === 'pass') return E.pass;
  if (best.type === 'exchange') return best.leave ? fill(E.trade, { ...words, letters: best.letters }) : E.tradeAll;
  if (reason.kind === 'endgame') return fill(lost >= 100 ? E.winsGame : E.savesGame, words);
  if (reason.kind === 'bingo') return fill(E.bingo, words);
  if (reason.kind === 'tile') {
    const n = words.more;
    return fill(E.kept, { ...words, tile: name(reason.tile), andScore: n > 0 ? ` and scores ${n} more` : n < 0 ? ` for ${-n} fewer point${n === -1 ? '' : 's'}` : '' });
  }
  if (reason.kind === 'reply') return fill(reason.lane == null ? E.gaveBack : E.opened, { ...words, points: Math.round(reason.points), lane: reason.lane == null ? '' : laneName(reason.lane) });
  if (reason.kind === 'keep') {
    if (!best.leave) return fill(E.nextTurn, words);
    return reason.after - reason.before >= LEAVE_BINGO_DROP / 2 ? fill(E.bingoChance, { ...words, after: pct(reason.after), before: pct(reason.before) }) : fill(E.leave, words);
  }
  if (words.more > 0) return fill(best.isBingo ? E.betterBingo : E.scores, words);
  return fill(E.overall, words);
}

// His word on the whole game. mistakes: [{ kind, best, lost, fixed }] in order.
export function recapLine(mistakes, turns) {
  const R = LINES.recap;
  if (!mistakes.length) return say(R.clean, turns);
  const tally = {};
  for (const m of mistakes) tally[m.kind] = (tally[m.kind] ?? 0) + 1;
  const [kind, n] = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
  if (n >= 2 && n * 2 >= mistakes.length && R.often[kind]) return R.often[kind];
  const stood = mistakes.filter((m) => !m.fixed).sort((a, b) => b.lost - a.lost)[0];
  if (!stood) return say(R.allFixed, turns);
  return stood.best.type === 'play' ? say(R.remember, turns, { best: stood.best.word }) : say(R.rememberTrade, turns);
}
