'use strict';

const crypto = require('crypto');
const { deriveTag, computeTier, calcWinRate } = require('./db_store');

const START_CHIPS = 100;
const MAX_CHIPS = 999999;
const DAILY_BONUS_CHIPS = 25;
const RESCUE_BONUS_CHIPS = 50;
const RESCUE_THRESHOLD = 10;
const RESCUE_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour

const SHOP_ITEMS = {
  felts: [
    { id: 'verde', price: 0, pt: 'Verde Clássico', en: 'Classic Green' },
    { id: 'azul', price: 60, pt: 'Azul Boteco', en: 'Bar Blue' },
    { id: 'vinho', price: 80, pt: 'Vinho Velho', en: 'Vintage Burgundy' },
    { id: 'roxo', price: 140, pt: 'Roxo Neon', en: 'Neon Purple' },
    { id: 'preto', price: 250, pt: 'Preto VIP', en: 'VIP Black' },
  ],
  cues: [
    { id: 'classico', price: 0, pt: 'Clássico', en: 'Classic' },
    { id: 'madeira', price: 50, pt: 'Madeira de Lei', en: 'Hardwood' },
    { id: 'brasil', price: 90, pt: 'Brasil', en: 'Brazil' },
    { id: 'ouro', price: 160, pt: 'Ouro', en: 'Gold' },
    { id: 'carbono', price: 220, pt: 'Carbono', en: 'Carbon' },
    { id: 'neon', price: 300, pt: 'Neon', en: 'Neon' },
  ],
  avatars: [
    { id: 'osmar', price: 0, pt: 'Tio Osmar', en: 'Uncle Ernie' },
    { id: 'edigar', price: 0, pt: 'Seu Edigar', en: 'Old Edigar' },
    { id: 'cida', price: 80, pt: 'Dona Cida', en: 'Aunt Cida' },
    { id: 'ze', price: 120, pt: 'Zé da Esquina', en: 'Corner Pete' },
    { id: 'chico', price: 180, pt: 'Chico Bigode', en: 'Big Sal' },
    { id: 'coronel', price: 260, pt: 'Coronel do Chope', en: 'Baron Draft' },
  ],
};

const VALID_FELT_IDS = new Set(SHOP_ITEMS.felts.map((i) => i.id));
const VALID_CUE_IDS = new Set(SHOP_ITEMS.cues.map((i) => i.id));
const VALID_AVATAR_IDS = new Set(SHOP_ITEMS.avatars.map((i) => i.id));

const BOT_WIN_REWARDS = {
  0: 10, // Fácil
  1: 20, // Normal
  2: 35, // Difícil
};
const PVP_FREE_WIN_REWARD = 15;

function utcDayStr() {
  return new Date().toISOString().slice(0, 10);
}

function createProfileStore(secretEnv) {
  const secretRaw = (secretEnv || '').trim();
  const hasPersistentSecret = secretRaw.length >= 16;
  const secretKey = hasPersistentSecret
    ? crypto.createHash('sha256').update(secretRaw).digest()
    : crypto.randomBytes(32);

  if (!hasPersistentSecret) {
    console.warn('[PROFILE] WARNING: PROFILE_SECRET not set (or <16 chars). Using ephemeral key; tokens reset on restart.');
  }

  // In-memory anti-replay tracker for the active server run
  /** @type {Map<string, number>} */
  const latestRevById = new Map();
  // Active single-use bot matches keyed by nonce
  /** @type {Map<string, any>} */
  const activeBotMatches = new Map();

  function signPayload(b64Payload) {
    return crypto.createHmac('sha256', secretKey).update(b64Payload).digest('base64url');
  }

  function encodeToken(profile) {
    const clean = normalizeProfile(profile);
    const json = JSON.stringify(clean);
    const b64 = Buffer.from(json, 'utf8').toString('base64url');
    const sig = signPayload(b64);
    latestRevById.set(clean.id, clean.rev);
    return `sp1.${b64}.${sig}`;
  }

  function normalizeProfile(src) {
    const p = src && typeof src === 'object' ? src : {};
    const id = (typeof p.id === 'string' && /^u-[a-z0-9]{8,20}$/i.test(p.id))
      ? p.id
      : 'u-' + crypto.randomBytes(6).toString('hex');
    const tag = (typeof p.tag === 'string' && /^[A-Z0-9]{4}$/.test(p.tag))
      ? p.tag
      : deriveTag(id);
    const felts = Array.isArray(p.unlocked_felts)
      ? Array.from(new Set(['verde', ...p.unlocked_felts.filter((x) => VALID_FELT_IDS.has(x))]))
      : ['verde'];
    const cues = Array.isArray(p.unlocked_cues)
      ? Array.from(new Set(['classico', ...p.unlocked_cues.filter((x) => VALID_CUE_IDS.has(x))]))
      : ['classico'];
    const avatars = Array.isArray(p.unlocked_avatars)
      ? Array.from(new Set(['osmar', 'edigar', ...p.unlocked_avatars.filter((x) => VALID_AVATAR_IDS.has(x))]))
      : ['osmar', 'edigar'];
    const felt = felts.includes(p.felt) ? p.felt : 'verde';
    const cue = cues.includes(p.cue) ? p.cue : 'classico';
    const avatar = avatars.includes(p.avatar) ? p.avatar : 'osmar';
    const safeInt = (v, def, min, max) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : def;
    };
    return {
      v: 1,
      id,
      tag,
      rev: safeInt(p.rev, 1, 1, 1000000000),
      name: (typeof p.name === 'string' ? p.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 18) : ''),
      chips: safeInt(p.chips, START_CHIPS, 0, MAX_CHIPS),
      wins: safeInt(p.wins, 0, 0, 1000000),
      losses: safeInt(p.losses, 0, 0, 1000000),
      streak: safeInt(p.streak, 0, 0, 1000000),
      best_streak: safeInt(p.best_streak, 0, 0, 1000000),
      unlocked_felts: felts,
      unlocked_cues: cues,
      unlocked_avatars: avatars,
      felt,
      cue,
      avatar,
      daily_day: typeof p.daily_day === 'string' ? p.daily_day.slice(0, 10) : '',
      rescue_ts: safeInt(p.rescue_ts, 0, 0, 9999999999999),
      tutorial_seen: Boolean(p.tutorial_seen),
    };
  }

  function createFreshProfile(name = '') {
    return normalizeProfile({
      id: 'u-' + crypto.randomBytes(6).toString('hex'),
      rev: 1,
      name,
      chips: START_CHIPS,
    });
  }

  function loadOrCreate(token, fallbackName = '') {
    if (!token || typeof token !== 'string') {
      return { profile: createFreshProfile(fallbackName), tampered: false, replayed: false };
    }
    const parts = token.trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'sp1') {
      return { profile: createFreshProfile(fallbackName), tampered: true, replayed: false };
    }
    const [, b64, providedSig] = parts;
    const expectedSig = signPayload(b64);
    const a = Buffer.from(providedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { profile: createFreshProfile(fallbackName), tampered: true, replayed: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    } catch {
      return { profile: createFreshProfile(fallbackName), tampered: true, replayed: false };
    }
    const profile = normalizeProfile(parsed);
    const seenRev = latestRevById.get(profile.id);
    if (typeof seenRev === 'number' && profile.rev < seenRev) {
      return { profile: createFreshProfile(fallbackName), tampered: false, replayed: true };
    }
    latestRevById.set(profile.id, profile.rev);
    return { profile, tampered: false, replayed: false };
  }

  function bump(profile) {
    profile.rev = (Number(profile.rev) || 0) + 1;
    return profile;
  }

  function findShopItem(category, id) {
    const list = category === 'felt' ? SHOP_ITEMS.felts
      : category === 'cue' ? SHOP_ITEMS.cues
      : category === 'avatar' ? SHOP_ITEMS.avatars
      : null;
    if (!list) return null;
    return list.find((item) => item.id === id) || null;
  }

  function unlockFieldFor(category) {
    return category === 'felt' ? 'unlocked_felts'
      : category === 'cue' ? 'unlocked_cues'
      : category === 'avatar' ? 'unlocked_avatars'
      : null;
  }

  function buyItem(profile, category, id) {
    const item = findShopItem(category, id);
    const field = unlockFieldFor(category);
    if (!item || !field) {
      return { ok: false, reason: 'invalid_item' };
    }
    if (profile[field].includes(id)) {
      profile[category] = id;
      bump(profile);
      return { ok: true, already_owned: true, item };
    }
    if (profile.chips < item.price) {
      return { ok: false, reason: 'insufficient_chips', needed: item.price };
    }
    profile.chips -= item.price;
    profile[field].push(id);
    profile[category] = id;
    bump(profile);
    return { ok: true, already_owned: false, item };
  }

  function setLoadout(profile, felt, cue, avatar) {
    let changed = false;
    if (felt && profile.unlocked_felts.includes(felt) && profile.felt !== felt) {
      profile.felt = felt;
      changed = true;
    }
    if (cue && profile.unlocked_cues.includes(cue) && profile.cue !== cue) {
      profile.cue = cue;
      changed = true;
    }
    if (avatar && profile.unlocked_avatars.includes(avatar) && profile.avatar !== avatar) {
      profile.avatar = avatar;
      changed = true;
    }
    if (changed) bump(profile);
    return changed;
  }

  function claimDaily(profile) {
    const today = utcDayStr();
    if (profile.daily_day === today) {
      return { ok: false, reason: 'already_claimed' };
    }
    profile.daily_day = today;
    profile.chips = Math.min(MAX_CHIPS, profile.chips + DAILY_BONUS_CHIPS);
    bump(profile);
    return { ok: true, bonus: DAILY_BONUS_CHIPS };
  }

  function claimRescue(profile) {
    if (profile.chips >= RESCUE_THRESHOLD) {
      return { ok: false, reason: 'not_broke' };
    }
    const now = Date.now();
    if (profile.rescue_ts > 0 && now - profile.rescue_ts < RESCUE_COOLDOWN_MS) {
      const waitMin = Math.ceil((RESCUE_COOLDOWN_MS - (now - profile.rescue_ts)) / 60000);
      return { ok: false, reason: 'cooldown', wait_min: waitMin };
    }
    profile.rescue_ts = now;
    profile.chips = Math.min(MAX_CHIPS, profile.chips + RESCUE_BONUS_CHIPS);
    bump(profile);
    return { ok: true, bonus: RESCUE_BONUS_CHIPS };
  }

  function startBotMatch(profile, botLevel, bet) {
    const lvl = Math.max(0, Math.min(2, Number.isFinite(Number(botLevel)) ? Math.round(Number(botLevel)) : 1));
    const safeBet = Math.max(0, Math.min(500, Number.isFinite(Number(bet)) ? Math.round(Number(bet)) : 0));
    if (safeBet > 0 && profile.chips < safeBet) {
      return { ok: false, reason: 'insufficient_chips', needed: safeBet };
    }
    const nonce = 'bm-' + crypto.randomBytes(6).toString('hex');
    activeBotMatches.set(nonce, {
      profileId: profile.id,
      botLevel: lvl,
      bet: safeBet,
      startedAt: Date.now(),
    });
    // Prune stale bot matches older than 2 hours
    if (activeBotMatches.size > 500) {
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const [k, v] of activeBotMatches.entries()) {
        if (v.startedAt < cutoff) activeBotMatches.delete(k);
      }
    }
    return { ok: true, match_token: nonce, bet: safeBet, bot_level: lvl };
  }

  function finishBotMatch(profile, matchToken, won) {
    const rec = activeBotMatches.get(matchToken);
    if (!rec || rec.profileId !== profile.id) {
      return { ok: false, reason: 'invalid_match' };
    }
    activeBotMatches.delete(matchToken);
    const delta = applyMatchOutcome(profile, Boolean(won), rec.bet, true, rec.botLevel);
    return { ok: true, delta };
  }

  function applyMatchOutcome(profile, won, bet, isBot, botLevel = 1) {
    const safeBet = Math.max(0, Math.min(500, Math.floor(Number(bet) || 0)));
    let delta = 0;
    if (won) {
      profile.wins += 1;
      profile.streak += 1;
      if (profile.streak > profile.best_streak) profile.best_streak = profile.streak;
      if (safeBet > 0) {
        delta = safeBet;
      } else {
        delta = isBot ? (BOT_WIN_REWARDS[botLevel] || 20) : PVP_FREE_WIN_REWARD;
      }
      profile.chips = Math.min(MAX_CHIPS, profile.chips + delta);
    } else {
      profile.losses += 1;
      profile.streak = 0;
      if (safeBet > 0) {
        const take = Math.min(profile.chips, safeBet);
        profile.chips -= take;
        delta = -take;
      }
    }
    bump(profile);
    return delta;
  }

  function publicProfile(profile) {
    const today = utcDayStr();
    const now = Date.now();
    const rescueReady = profile.chips < RESCUE_THRESHOLD && (now - profile.rescue_ts >= RESCUE_COOLDOWN_MS);
    return {
      id: profile.id,
      tag: profile.tag || deriveTag(profile.id),
      name: profile.name,
      chips: profile.chips,
      wins: profile.wins,
      losses: profile.losses,
      win_rate: calcWinRate(profile.wins, profile.losses),
      tier: computeTier(profile.wins),
      streak: profile.streak,
      best_streak: profile.best_streak,
      unlocked_felts: profile.unlocked_felts,
      unlocked_cues: profile.unlocked_cues,
      unlocked_avatars: profile.unlocked_avatars,
      felt: profile.felt,
      cue: profile.cue,
      avatar: profile.avatar,
      tutorial_seen: profile.tutorial_seen,
      daily_available: profile.daily_day !== today,
      rescue_available: rescueReady,
      daily_bonus: DAILY_BONUS_CHIPS,
      rescue_bonus: RESCUE_BONUS_CHIPS,
    };
  }

  return {
    SHOP_ITEMS,
    VALID_FELT_IDS,
    VALID_CUE_IDS,
    VALID_AVATAR_IDS,
    hasPersistentSecret,
    loadOrCreate,
    createFreshProfile,
    normalizeProfile,
    encodeToken,
    bump,
    buyItem,
    setLoadout,
    claimDaily,
    claimRescue,
    startBotMatch,
    finishBotMatch,
    applyMatchOutcome,
    publicProfile,
  };
}

module.exports = {
  createProfileStore,
  SHOP_ITEMS,
  START_CHIPS,
};
