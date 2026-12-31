'use strict';

const crypto = require('crypto');

const TAG_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REQUEST_TIMEOUT_MS = 5000;
const LEADERBOARD_CACHE_MS = 15000;

function computeTier(wins) {
  const w = Math.max(0, Math.floor(Number(wins) || 0));
  if (w >= 20) return { id: 'lenda', pt: 'Dono da Bola 8', en: '8-Ball Sovereign', color: '#ff7043' };
  if (w >= 10) return { id: 'mestre', pt: 'Rei da Tabela', en: 'Bank-Shot Boss', color: '#facc15' };
  if (w >= 5) return { id: 'rei', pt: 'Taco de Ouro', en: 'Golden Cue', color: '#38bdf8' };
  if (w >= 2) return { id: 'canto', pt: 'Bola Branca na Caçapa', en: 'Scratch Magnet', color: '#4ade80' };
  return { id: 'furada', pt: 'Rasga-Pano', en: 'Felt Ripper', color: '#94a3b8' };
}

function calcWinRate(wins, losses) {
  const w = Math.max(0, Number(wins) || 0);
  const l = Math.max(0, Number(losses) || 0);
  const tot = w + l;
  return tot > 0 ? Math.round((w / tot) * 100) : 0;
}

function deriveTag(id) {
  const hash = crypto.createHash('sha256').update(String(id || '')).digest();
  let tag = '';
  for (let i = 0; i < 4; i++) {
    tag += TAG_CHARS[hash[i] % TAG_CHARS.length];
  }
  return tag;
}

function createDbStore(urlEnv, keyEnv) {
  const baseUrl = String(urlEnv || '').trim().replace(/\/+$/, '');
  const apiKey = String(keyEnv || '').trim();
  const enabled = Boolean(baseUrl && apiKey && baseUrl.startsWith('https://'));
  const isLegacyJwt = apiKey.startsWith('eyJ');

  let leaderboardCache = { ts: 0, rows: [] };
  let lastError = null;
  let lastOkAt = 0;

  if (enabled) {
    console.log(`[DB] Supabase PostgREST enabled (url=${baseUrl}, key_kind=${isLegacyJwt ? 'legacy_jwt' : 'sb_secret'})`);
  } else {
    console.log('[DB] Supabase disabled (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set); running with HMAC-only profiles.');
  }

  function buildHeaders(extra = {}) {
    const h = {
      apikey: apiKey,
      'Content-Type': 'application/json',
      ...extra,
    };
    // New opaque sb_secret_ keys MUST be passed only in apikey header, NOT Authorization: Bearer.
    if (isLegacyJwt) {
      h.Authorization = `Bearer ${apiKey}`;
    }
    return h;
  }

  async function request(pathAndQuery, options = {}) {
    if (!enabled) return { ok: false, disabled: true, status: 0, data: null };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${baseUrl}/rest/v1/${pathAndQuery}`, {
        method: options.method || 'GET',
        headers: buildHeaders(options.headers || {}),
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (!res.ok) {
        lastError = `${res.status}`;
        return { ok: false, status: res.status, data };
      }
      lastOkAt = Date.now();
      lastError = null;
      return { ok: true, status: res.status, data };
    } catch (err) {
      lastError = err && err.name === 'AbortError' ? 'timeout' : 'network_error';
      return { ok: false, status: 0, data: null, error: lastError };
    } finally {
      clearTimeout(timer);
    }
  }

  function toRow(profile) {
    return {
      id: profile.id,
      display_name: profile.name || 'Jogador',
      tag: profile.tag || deriveTag(profile.id),
      rev: Number(profile.rev) || 1,
      chips: Number(profile.chips) || 0,
      wins: Number(profile.wins) || 0,
      losses: Number(profile.losses) || 0,
      streak: Number(profile.streak) || 0,
      best_streak: Number(profile.best_streak) || 0,
      unlocked_felts: Array.isArray(profile.unlocked_felts) ? profile.unlocked_felts : ['verde'],
      unlocked_cues: Array.isArray(profile.unlocked_cues) ? profile.unlocked_cues : ['classico'],
      unlocked_avatars: Array.isArray(profile.unlocked_avatars) ? profile.unlocked_avatars : ['osmar', 'edigar'],
      felt: profile.felt || 'verde',
      cue: profile.cue || 'classico',
      avatar: profile.avatar || 'osmar',
      daily_day: profile.daily_day || '',
      rescue_ts: Number(profile.rescue_ts) || 0,
      tutorial_seen: Boolean(profile.tutorial_seen),
      updated_at: new Date().toISOString(),
    };
  }

  function fromRow(row) {
    if (!row || typeof row !== 'object') return null;
    return {
      id: row.id,
      name: row.display_name || 'Jogador',
      tag: row.tag || deriveTag(row.id),
      rev: Number(row.rev) || 1,
      chips: Number(row.chips),
      wins: Number(row.wins) || 0,
      losses: Number(row.losses) || 0,
      streak: Number(row.streak) || 0,
      best_streak: Number(row.best_streak) || 0,
      unlocked_felts: Array.isArray(row.unlocked_felts) ? row.unlocked_felts : ['verde'],
      unlocked_cues: Array.isArray(row.unlocked_cues) ? row.unlocked_cues : ['classico'],
      unlocked_avatars: Array.isArray(row.unlocked_avatars) ? row.unlocked_avatars : ['osmar', 'edigar'],
      felt: row.felt || 'verde',
      cue: row.cue || 'classico',
      avatar: row.avatar || 'osmar',
      daily_day: row.daily_day || '',
      rescue_ts: Number(row.rescue_ts) || 0,
      tutorial_seen: Boolean(row.tutorial_seen),
    };
  }

  async function getProfile(id) {
    if (!enabled || !id) return null;
    const qs = `profiles?id=eq.${encodeURIComponent(id)}&select=*&limit=1`;
    const res = await request(qs);
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return null;
    return fromRow(res.data[0]);
  }

  async function upsertProfile(profile) {
    if (!enabled || !profile || !profile.id) return false;
    const res = await request('profiles?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: toRow(profile),
    });
    if (res.ok) {
      leaderboardCache.ts = 0;
    }
    return res.ok;
  }

  async function recordMatch({ id, room_code, mode, winner_id, loser_id, bet, shots_count, skills_count }) {
    if (!enabled || !id) return false;
    const res = await request('matches?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: {
        id: String(id),
        room_code: String(room_code || ''),
        mode: String(mode || 'pvp'),
        winner_id: winner_id || null,
        loser_id: loser_id || null,
        bet: Math.max(0, Math.floor(Number(bet) || 0)),
        shots_count: Math.max(0, Math.floor(Number(shots_count) || 0)),
        skills_count: Math.max(0, Math.floor(Number(skills_count) || 0)),
      },
    });
    if (res.ok) {
      leaderboardCache.ts = 0;
    }
    return res.ok;
  }

  async function getLeaderboard(limit = 20) {
    if (!enabled) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const now = Date.now();
    if (now - leaderboardCache.ts < LEADERBOARD_CACHE_MS && leaderboardCache.rows.length > 0) {
      return leaderboardCache.rows.slice(0, safeLimit);
    }
    const qs = `leaderboard_top?select=id,display_name,tag,avatar,wins,losses,best_streak,chips&limit=${safeLimit}`;
    const res = await request(qs);
    if (!res.ok || !Array.isArray(res.data)) {
      return leaderboardCache.rows.slice(0, safeLimit);
    }
    const rows = res.data.map((r, i) => {
      const wins = Number(r.wins) || 0;
      const losses = Number(r.losses) || 0;
      return {
        rank: i + 1,
        id: r.id,
        name: r.display_name || 'Jogador',
        tag: r.tag || deriveTag(r.id),
        avatar: r.avatar || 'osmar',
        wins,
        losses,
        win_rate: calcWinRate(wins, losses),
        tier: computeTier(wins),
        best_streak: Number(r.best_streak) || 0,
        chips: Number(r.chips) || 0,
      };
    });
    leaderboardCache = { ts: now, rows };
    return rows;
  }

  async function ping() {
    if (!enabled) return { enabled: false, ok: false };
    const res = await request('profiles?select=id&limit=1');
    return { enabled: true, ok: res.ok, status: res.status, error: res.ok ? null : lastError };
  }

  function status() {
    return {
      enabled,
      ok: enabled && !lastError && lastOkAt > 0,
      last_error: lastError,
    };
  }

  async function getPublicCard(id) {
    if (!enabled || !id) return null;
    const qs = `profiles?id=eq.${encodeURIComponent(id)}&select=id,display_name,tag,avatar,felt,cue,wins,losses,best_streak,chips&limit=1`;
    const res = await request(qs);
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return null;
    const r = res.data[0];
    const wins = Number(r.wins) || 0;
    const losses = Number(r.losses) || 0;
    return {
      id: r.id,
      name: r.display_name || 'Jogador',
      tag: r.tag || deriveTag(r.id),
      avatar: r.avatar || 'osmar',
      felt: r.felt || 'verde',
      cue: r.cue || 'classico',
      wins,
      losses,
      win_rate: calcWinRate(wins, losses),
      tier: computeTier(wins),
      best_streak: Number(r.best_streak) || 0,
      chips: Number(r.chips) || 0,
    };
  }

  return {
    enabled,
    deriveTag,
    computeTier,
    calcWinRate,
    getProfile,
    getPublicCard,
    upsertProfile,
    recordMatch,
    getLeaderboard,
    ping,
    status,
  };
}

module.exports = {
  createDbStore,
  deriveTag,
  computeTier,
  calcWinRate,
};