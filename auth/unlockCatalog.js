// Which unlocks are in each category: a mirror of whiffers/src/data/unlocks.js
// (ids and categories only). Used to check looks earned by finishing a
// category or finding every unlock (auth/looks.js). Keep in step with the
// site's catalog when unlocks are added.

export const UNLOCK_CATEGORY_IDS = {
  bots: ['first-whiff', 'climbing-the-ladder', 'wally-slayer', 'beat-rookie', 'beat-pro', 'beat-allstar', 'wallys-nightmare', 'dear-diana', 'unbothered', 'comeback-kid', 'houdini', 'photo-finish', 'dead-heat', 'lockdown', 'novice-mistake', 'training-wheels', 'cheese-board'],
  moments: ['six-hundred', 'bingo-machine', 'opening-salvo', 'out-in-style', 'triple-triple', 'big-fish', 'buzzer-beater', 'sloth', 'say-the-name', 'minimalist'],
  modes: ['twisted-rules', 'drawback-collector', 'hippo', 'inchworm', 'masochist', 'clowned', 'soft-landing', 'glutton', 'say-cheese'],
  arcade: ['heads-still-attached', 'museum-curator', 'off-with-his-head', 'phony-hunter', 'escape-artist'],
  study: ['clean-sweep', 'endgame-grinder', 'hard-mode', 'phone-a-friend', 'mad-scientist', 'bring-it', 'mirror-match', 'story-time'],
  hidden: ['disco', 'rack-juggler', 'self-reference', 'ego-check', 'not-a-word', 'dictionary-diver', 'night-shift', 'white-flag', 'stalemate', 'shh', 'time-traveller', 'telestrator', 'whiffulized', 'lost', 'old-habits', 'finger-food', 'issuing', 'command-not-found'],
  friends: ['daily-regular', 'ten-games', 'fifty-games', 'two-hundred-games', 'snow-day', 'human-contact', 'friendly-fire', 'best-buds'],
};

export const ALL_UNLOCK_IDS = Object.values(UNLOCK_CATEGORY_IDS).flat();
