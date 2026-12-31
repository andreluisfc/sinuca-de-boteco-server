'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createProfileStore } = require('./profile_store');
const { createDbStore } = require('./db_store');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROOMS = 100;
const MAX_PAYLOAD = 64 * 1024;
const HEARTBEAT_MS = 25000;
const MAX_MATCH_LOGS = 50;
const MAX_EVENTS_PER_MATCH = 300;
const DESYNC_DELTA_THRESHOLD = 0.005; // 5mm
const LOG_TOKEN = (process.env.LOG_TOKEN || '').trim();
const profileStore = createProfileStore(process.env.PROFILE_SECRET || '');
const dbStore = createDbStore(process.env.SUPABASE_URL || '', process.env.SUPABASE_SERVICE_ROLE_KEY || '');
const ALLOWED_TAUNTS = new Set(['laugh', 'horn', 'ihhh', 'clap', 'chicken', 'boo']);
const ALLOWED_SKILLS = new Set([
  'astigmatismo', 'vesgueira', 'parkinson', 'miopia', 'cachaca',
  'daltonismo', 'ventilador', 'apagao', 'borracha', 'soluco', 'cerveja',
  'olho_vidro', 'espelho', 'terremoto', 'fantasma',
]);
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pck': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** @type {Map<string, any>} */
const rooms = new Map();
/** @type {Map<string, any>} */
const clients = new Map();
/** @type {Array<any>} */
const matchLogs = [];
/** @type {Map<string, any>} */
const matchLogById = new Map();
/** @type {Array<{clientId: string, bet: number, fastMode: boolean, rules: any, joinedAt: number}>} */
const matchQueue = [];

function removeFromQueue(clientId) {
  const idx = matchQueue.findIndex((q) => q.clientId === clientId);
  if (idx !== -1) {
    matchQueue.splice(idx, 1);
    broadcastQueueCount();
    return true;
  }
  return false;
}

function broadcastQueueCount() {
  broadcastAll({ type: 'queue_count', count: matchQueue.length });
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeMatchId() {
  const iso = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `M-${iso}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

function startMatchLog(room, trigger) {
  if (room.activeMatchLog && !room.activeMatchLog.ended_at) {
    endMatchLog(room, trigger === 'rematch' ? 'rematch' : 'restarted');
  }
  const host = room.players[0] ? room.players[0].name : 'Host';
  const guest = room.players[1] ? room.players[1].name : 'Guest';
  const now = Date.now();
  const entry = {
    id: makeMatchId(),
    room_code: room.code,
    room_name: room.name,
    trigger,
    seed: room.seed,
    rules: room.rules,
    felt: room.felt,
    cue: room.cue,
    bet: room.bet,
    fast_mode: Boolean(room.fastMode),
    players: [host, guest],
    started_at: new Date(now).toISOString(),
    started_ms: now,
    ended_at: null,
    end_reason: null,
    winner: null,
    shots_count: 0,
    skills_count: 0,
    slaps_count: 0,
    sync_reports: 0,
    desync_count: 0,
    pocket_diff_count: 0,
    max_ball_delta: 0,
    events_dropped: 0,
    events: [],
  };
  room.activeMatchLog = entry;
  matchLogs.unshift(entry);
  matchLogById.set(entry.id, entry);
  while (matchLogs.length > MAX_MATCH_LOGS) {
    const old = matchLogs.pop();
    if (old) matchLogById.delete(old.id);
  }
  recordMatchEvent(room, 'match_started', {
    seed: room.seed,
    players: entry.players,
    fast_mode: entry.fast_mode,
    trigger,
  });
  console.log('[MATCH_LOG]', JSON.stringify({
    ev: 'match_started',
    id: entry.id,
    room: room.code,
    players: entry.players,
    seed: room.seed,
  }));
}

function recordMatchEvent(room, kind, data = {}) {
  const entry = room && room.activeMatchLog;
  if (!entry) return;
  const ev = {
    t_ms: Math.max(0, Date.now() - entry.started_ms),
    kind,
    ...data,
  };
  if (entry.events.length < MAX_EVENTS_PER_MATCH) {
    entry.events.push(ev);
  } else {
    entry.events_dropped += 1;
  }
}

function endMatchLog(room, reason, winner = null) {
  const entry = room && room.activeMatchLog;
  if (!entry || entry.ended_at) return;
  entry.ended_at = new Date().toISOString();
  entry.end_reason = reason;
  if (winner !== null && winner !== undefined) entry.winner = winner;
  recordMatchEvent(room, 'match_ended', { reason, winner: entry.winner });
  console.log('[MATCH_LOG]', JSON.stringify({
    ev: 'match_ended',
    id: entry.id,
    room: entry.room_code,
    reason,
    winner: entry.winner,
    shots: entry.shots_count,
    desyncs: entry.desync_count,
    max_delta: entry.max_ball_delta,
  }));
}

function summarizeMatchLog(entry) {
  return {
    id: entry.id,
    room_code: entry.room_code,
    room_name: entry.room_name,
    players: entry.players,
    seed: entry.seed,
    fast_mode: entry.fast_mode,
    started_at: entry.started_at,
    ended_at: entry.ended_at,
    end_reason: entry.end_reason,
    winner: entry.winner,
    shots_count: entry.shots_count,
    skills_count: entry.skills_count,
    slaps_count: entry.slaps_count,
    sync_reports: entry.sync_reports,
    desync_count: entry.desync_count,
    pocket_diff_count: entry.pocket_diff_count,
    max_ball_delta: Number(entry.max_ball_delta.toFixed(6)),
    events_count: entry.events.length,
    events_dropped: entry.events_dropped,
  };
}

function isLogAuthorized(req, reqUrl) {
  if (!LOG_TOKEN) return true;
  const q = (reqUrl.searchParams.get('token') || '').trim();
  const auth = String(req.headers.authorization || '').trim();
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const candidate = q || bearer;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(LOG_TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeSyncReport(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const maxDeltaRaw = Number(src.max_delta);
  const maxDelta = Number.isFinite(maxDeltaRaw) ? Math.max(0, Math.min(20, maxDeltaRaw)) : 0;
  const worstBall = Number.isInteger(Number(src.worst_ball)) ? Number(src.worst_ball) : -1;
  const pocketDiffs = [];
  if (Array.isArray(src.pocket_diffs)) {
    for (const d of src.pocket_diffs.slice(0, 16)) {
      if (!d || typeof d !== 'object') continue;
      pocketDiffs.push({
        id: Number(d.id),
        local: Boolean(d.local),
        host: Boolean(d.host),
      });
    }
  }
  const cleanStrArr = (arr) => (Array.isArray(arr) ? arr.slice(0, 12).map((x) => sanitizeText(String(x), 24, '')) : []);
  const cleanNumArr = (arr) => (Array.isArray(arr) ? arr.slice(0, 2).map((x) => (Number.isFinite(Number(x)) ? Number(x) : -1)) : []);
  const turnLocal = Number.isFinite(Number(src.turn_local)) ? Number(src.turn_local) : -1;
  const turnHost = Number.isFinite(Number(src.turn_host)) ? Number(src.turn_host) : -1;
  const turnMismatch = Boolean(src.turn_mismatch) || (turnLocal !== -1 && turnHost !== -1 && turnLocal !== turnHost);
  const curseMismatch = Boolean(src.curse_mismatch);
  const skillCountMismatch = Boolean(src.skill_count_mismatch);
  const beerMismatch = Boolean(src.beer_mismatch);
  const localWasRolling = Boolean(src.local_was_rolling);
  // Ignore transient turn_mismatch caused purely by Guest still rolling the last frames of a synced shot
  const realTurnMismatch = turnMismatch && !localWasRolling;
  const isDesync = (
    maxDelta > DESYNC_DELTA_THRESHOLD ||
    pocketDiffs.length > 0 ||
    realTurnMismatch ||
    curseMismatch ||
    skillCountMismatch ||
    beerMismatch
  );
  return {
    shot_seq: Number.isFinite(Number(src.shot_seq)) ? Math.max(0, Math.floor(Number(src.shot_seq))) : 0,
    max_delta: Number(maxDelta.toFixed(6)),
    worst_ball: worstBall,
    pocket_diffs: pocketDiffs,
    turn_local: turnLocal,
    turn_host: turnHost,
    turn_mismatch: turnMismatch,
    curses_local: cleanStrArr(src.curses_local),
    curses_host: cleanStrArr(src.curses_host),
    curse_mismatch: curseMismatch,
    skill_counts_local: cleanNumArr(src.skill_counts_local),
    skill_counts_host: cleanNumArr(src.skill_counts_host),
    skill_count_mismatch: skillCountMismatch,
    beer_mismatch: beerMismatch,
    local_was_rolling: Boolean(src.local_was_rolling),
    fps_hint: Number.isFinite(Number(src.fps_hint)) ? Math.max(0, Math.min(999, Math.round(Number(src.fps_hint)))) : 0,
    is_desync: isDesync,
  };
}

function renderLogsHtml(tokenQuery = '') {
  const qs = tokenQuery ? `?token=${encodeURIComponent(tokenQuery)}` : '';
  const totalDesyncs = matchLogs.reduce((acc, m) => acc + m.desync_count, 0);
  const rows = matchLogs.map((m) => {
    const s = summarizeMatchLog(m);
    const status = s.ended_at ? escapeHtml(s.end_reason || 'encerrada') : '<strong style="color:#72f09b">em jogo</strong>';
    const dStyle = s.desync_count > 0 ? 'color:#ff6b57;font-weight:700' : 'color:#72f09b';
    return `<tr>
      <td><a href="/logs/${encodeURIComponent(s.id)}${qs}" style="color:#f5c556">${escapeHtml(s.id)}</a></td>
      <td>${escapeHtml(s.room_code)}</td>
      <td>${escapeHtml(s.players.join(' vs '))}</td>
      <td>${escapeHtml(s.started_at)}</td>
      <td>${s.shots_count}</td>
      <td>${s.skills_count}</td>
      <td>${s.slaps_count}</td>
      <td style="${dStyle}">${s.desync_count} (Δ ${(s.max_ball_delta * 1000).toFixed(2)} mm)</td>
      <td>${status}</td>
    </tr>`;
  }).join('');
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sinuca de Boteco - Logs Multiplayer</title>
  <style>
    body{margin:0;background:#140e0a;color:#f7edd9;font-family:system-ui,-apple-system,sans-serif;padding:24px}
    .wrap{max-width:1180px;margin:0 auto}
    h1{margin:0 0 8px;color:#f5c556;font-size:24px}
    p{margin:6px 0 16px;color:#d6c3a4;font-size:14px}
    a{color:#f5c556}
    .bar{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px}
    .pill{background:#231710;border:1px solid #6b4e27;border-radius:10px;padding:10px 14px;font-size:13px}
    table{width:100%;border-collapse:collapse;background:#1c130d;border:1px solid #6b4e27;border-radius:10px;overflow:hidden;font-size:13px}
    th,td{padding:10px 12px;border-bottom:1px solid #38271b;text-align:left}
    th{background:#281b12;color:#f5c556;font-weight:600}
    tr:hover td{background:#241810}
    .empty{padding:24px;text-align:center;color:#bfa988}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Sinuca de Boteco · Logs Multiplayer</h1>
    <p>Buffer em memória das últimas ${MAX_MATCH_LOGS} partidas (reseta ao reiniciar o servidor Free). JSON: <a href="/logs${qs ? qs + '&' : '?'}format=json">/logs?format=json</a> · Só divergências: <a href="/logs/desyncs${qs}">/logs/desyncs</a></p>
    <div class="bar">
      <div class="pill">Partidas salvas: <strong>${matchLogs.length}</strong></div>
      <div class="pill">Divergências detectadas: <strong style="color:${totalDesyncs > 0 ? '#ff6b57' : '#72f09b'}">${totalDesyncs}</strong></div>
      <div class="pill">Salas ativas: <strong>${rooms.size}</strong></div>
      <div class="pill">Clientes: <strong>${clients.size}</strong></div>
    </div>
    <table>
      <thead>
        <tr><th>Match ID</th><th>Sala</th><th>Jogadores</th><th>Início (UTC)</th><th>Tacadas</th><th>Skills</th><th>Tapas</th><th>Divergências (max Δ)</th><th>Status</th></tr>
      </thead>
      <tbody>${rows || '<tr><td colspan="9" class="empty">Nenhuma partida registrada desde o último boot.</td></tr>'}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function sanitizeText(val, maxLen, fallback = '') {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

function hashSecret(text) {
  return crypto.createHash('sha256').update(String(text)).digest();
}

function passwordMatches(roomHash, inputPw) {
  if (!roomHash) return true;
  const candidate = hashSecret(sanitizeText(inputPw, 40, ''));
  return crypto.timingSafeEqual(roomHash, candidate);
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 3; i++) {
      code += CODE_LETTERS[crypto.randomInt(0, CODE_LETTERS.length)];
    }
    code += '-' + String(crypto.randomInt(10, 99));
    if (!rooms.has(code)) return code;
  }
  return 'S-' + crypto.randomBytes(2).toString('hex').toUpperCase();
}

function safeRules(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ballMode = ['normal', 'snooker', 'grande'].includes(src.ball_mode) ? src.ball_mode : 'normal';
  const timer = Number(src.turn_timer);
  return {
    aim_guide: src.aim_guide !== false,
    ball_mode: ballMode,
    skills: src.skills !== false,
    edigar: src.edigar !== false,
    slap: src.slap !== false,
    bot_level: Math.max(0, Math.min(2, Number.isFinite(Number(src.bot_level)) ? Math.round(Number(src.bot_level)) : 1)),
    turn_timer: [0, 20, 35].includes(timer) ? timer : 0,
  };
}

function publicRoom(room) {
  const host = room.players[0] || null;
  const guest = room.players[1] || null;
  const guestName = guest ? guest.name : 'Aguardando...';
  const playerCount = (host ? 1 : 0) + (guest ? 1 : 0);
  return {
    code: room.code,
    name: room.name,
    host: host ? host.name : 'Host',
    guest: guestName,
    host_avatar: host && host.avatar ? host.avatar : 'osmar',
    guest_avatar: guest && guest.avatar ? guest.avatar : '',
    private: Boolean(room.passwordHash),
    mode: 'pvp',
    players: playerCount,
    max_players: 2,
    in_match: Boolean(room.inMatch),
    rules: room.rules,
    felt: room.felt,
    cue: room.cue,
    bet: room.bet,
    fast_mode: Boolean(room.fastMode),
    host_id: host ? host.id : '',
    guest_id: guest ? guest.id : '',
    series: Array.isArray(room.series) ? room.series : [0, 0],
  };
}

function getRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.mode !== 'pvp') continue;
    list.push(publicRoom(room));
  }
  list.sort((a, b) => Number(a.players >= 2) - Number(b.players >= 2));
  return list.slice(0, 40);
}

function send(ws, payload) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed socket race
  }
}

function broadcastAll(payload) {
  const msg = JSON.stringify(payload);
  for (const client of clients.values()) {
    if (client.ws.readyState === 1) {
      try {
        client.ws.send(msg);
      } catch {
        // ignore
      }
    }
  }
}

function broadcastRoom(room, payload, excludeId = null) {
  const msg = JSON.stringify(payload);
  for (const p of room.players) {
    if (!p || p.id === excludeId) continue;
    const client = clients.get(p.id);
    if (client && client.ws.readyState === 1) {
      try {
        client.ws.send(msg);
      } catch {
        // ignore
      }
    }
  }
}

function broadcastRoomList() {
  broadcastAll({ type: 'rooms_list', rooms: getRoomList() });
}

function seatOf(room, clientId) {
  if (room.players[0] && room.players[0].id === clientId) return 0;
  if (room.players[1] && room.players[1].id === clientId) return 1;
  return -1;
}

function leaveCurrentRoom(client, silent = false) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  client.roomCode = null;
  if (!room) return;

  const seat = seatOf(room, client.id);
  if (seat === -1) return;

  const leavingName = client.name;
  room.players[seat] = null;

  const remaining = room.players.filter(Boolean);
  if (remaining.length === 0) {
    endMatchLog(room, 'all_left');
    rooms.delete(room.code);
    if (!silent) send(client.ws, { type: 'room_left' });
    broadcastRoomList();
    return;
  }

  // Promote guest to host if host left
  if (!room.players[0] && room.players[1]) {
    room.players[0] = room.players[1];
    room.players[1] = null;
    room.inMatch = false;
  } else {
    room.inMatch = false;
  }
  recordMatchEvent(room, 'opponent_left', { name: leavingName, seat });
  endMatchLog(room, 'opponent_left');

  if (!silent) send(client.ws, { type: 'room_left' });
  broadcastRoom(room, {
    type: 'opponent_left',
    name: leavingName,
    room: publicRoom(room),
  });
  broadcastRoom(room, {
    type: 'chat',
    sender: 'Sistema',
    text: `${leavingName} saiu da sala.`,
    is_system: true,
  });
  broadcastRoomList();
}

function maskStateForSeat(rawState, targetSeat) {
  const clone = JSON.parse(JSON.stringify(rawState));
  const opp = 1 - targetSeat;
  if (Array.isArray(clone.player_skills) && clone.player_skills.length === 2) {
    // Keep opponent's held skills completely hidden (count placeholders only)
    clone.player_skills[opp] = clone.player_skills[opp].map(() => '__secret__');
  }
  if (Array.isArray(clone.active_curses) && clone.active_curses.length === 2) {
    const cur = Number(clone.current_player);
    // Hide queued curses on a player's next turn until that player's turn actually starts!
    if (cur !== targetSeat) {
      clone.active_curses[targetSeat] = [];
      const curHasBeer = Array.isArray(rawState.active_curses[cur]) && rawState.active_curses[cur].includes('cerveja');
      if (!curHasBeer) {
        clone.beer_active = false;
      }
    }
    // Keep opponent's hidden queued curses private too when it's targetSeat's turn
    if (cur !== opp) {
      clone.active_curses[opp] = [];
    }
  }
  return clone;
}

function sanitizeBallSnapshot(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return null;
  const out = [];
  for (const b of raw) {
    if (!b || typeof b !== 'object') return null;
    const id = Number(b.id);
    const x = Number(b.x);
    const y = Number(b.y);
    if (!Number.isInteger(id) || id < 0 || id > 15) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    out.push({ id, x, y, pocketed: Boolean(b.pocketed) });
  }
  return out;
}

function rateLimitOk(client, bucket, minGapMs) {
  const now = Date.now();
  const last = client.rate[bucket] || 0;
  if (now - last < minGapMs) return false;
  client.rate[bucket] = now;
  return true;
}

function renderStatusHtml() {
  const roomCount = rooms.size;
  const playerCount = clients.size;
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sinuca de Boteco - Servidor Online</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#140e0a;color:#f7edd9;font-family:system-ui,-apple-system,sans-serif;padding:24px;box-sizing:border-box}
    .card{max-width:520px;width:100%;background:#231710;border:2px solid #d7a645;border-radius:16px;padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.55)}
    h1{margin:0 0 8px;color:#f5c556;font-size:26px}
    p{margin:8px 0;line-height:1.5;color:#e4d3b8}
    .stats{display:flex;gap:12px;margin:18px 0}
    .pill{flex:1;background:#160f0b;border:1px solid #6b4e27;border-radius:10px;padding:12px;text-align:center}
    .pill strong{display:block;font-size:22px;color:#72f09b}
    .pill span{font-size:12px;color:#bfa988;text-transform:uppercase;letter-spacing:.05em}
    code{background:#120c08;padding:2px 6px;border-radius:6px;color:#ffd875}
  </style>
</head>
<body>
  <main class="card">
    <h1>Sinuca de Boteco · API Online</h1>
    <p>Este endereço serve apenas a API e o WebSocket de salas multiplayer. Para jogar, acesse <a href="https://andrelfc.itch.io/sinuca-de-boteco" style="color:#f5c556">andrelfc.itch.io/sinuca-de-boteco</a>.</p>
    <div class="stats">
      <div class="pill"><strong>${roomCount}</strong><span>Salas abertas</span></div>
      <div class="pill"><strong>${playerCount}</strong><span>Conectados</span></div>
    </div>
    <p>Status: <code>OK</code> · Checagem: <code>/healthz</code> · WebSocket: <code>/ws</code></p>
  </main>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      ok: true,
      rooms: rooms.size,
      clients: clients.size,
      queue_size: matchQueue.length,
      db_enabled: dbStore.enabled,
      db_ok: dbStore.status().ok,
      match_logs: matchLogs.length,
      desyncs_total: matchLogs.reduce((acc, m) => acc + m.desync_count, 0),
      uptime_s: Math.floor(process.uptime()),
    }));
    return;
  }

  if (pathname === '/leaderboard') {
    const limitParam = Math.max(1, Math.min(50, Number(reqUrl.searchParams.get('limit') || 20) || 20));
    dbStore.getLeaderboard(limitParam).then((rows) => {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify({ ok: true, enabled: dbStore.enabled, rows }));
    }).catch(() => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, enabled: dbStore.enabled, rows: [] }));
    });
    return;
  }

  if (pathname === '/logs' || pathname === '/logs/desyncs' || pathname.startsWith('/logs/')) {
    if (!isLogAuthorized(req, reqUrl)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (pathname === '/logs/desyncs') {
      const flagged = matchLogs.filter((m) => m.desync_count > 0).map(summarizeMatchLog);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ total: flagged.length, matches: flagged }, null, 2));
      return;
    }
    if (pathname === '/logs') {
      if (reqUrl.searchParams.get('format') === 'json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          total: matchLogs.length,
          desyncs_total: matchLogs.reduce((acc, m) => acc + m.desync_count, 0),
          matches: matchLogs.map(summarizeMatchLog),
        }, null, 2));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderLogsHtml(reqUrl.searchParams.get('token') || ''));
      return;
    }
    const matchId = pathname.slice('/logs/'.length).trim();
    const entry = matchLogById.get(matchId);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'match_not_found', id: matchId }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ...summarizeMatchLog(entry),
      rules: entry.rules,
      felt: entry.felt,
      cue: entry.cue,
      bet: entry.bet,
      events: entry.events,
    }, null, 2));
    return;
  }

  // Static files for exported Godot HTML5 build in ./public
  if (fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) {
    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const fullPath = path.resolve(PUBLIC_DIR, safeRel);
    if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== path.join(PUBLIC_DIR, 'index.html')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      const ext = path.extname(fullPath).toLowerCase();
      const cacheHeader = (ext === '.html' || ext === '.pck')
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600';
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': cacheHeader,
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderStatusHtml());
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD,
});

wss.on('connection', (ws) => {
  const id = 'p-' + crypto.randomBytes(6).toString('hex');
  const client = {
    id,
    name: 'Jogador',
    profile: profileStore.loadOrCreate('', '').profile,
    roomCode: null,
    ws,
    isAlive: true,
    rate: {},
  };
  clients.set(id, client);

  send(ws, {
    type: 'welcome',
    id,
    rooms: getRoomList(),
    queue_count: matchQueue.length,
    leaderboard_enabled: dbStore.enabled,
    shop: profileStore.SHOP_ITEMS,
    persistent_profiles: profileStore.hasPersistentSecret || dbStore.enabled,
  });

  ws.on('pong', () => {
    client.isAlive = true;
  });

  ws.on('message', (rawBuf) => {
    let msg;
    try {
      msg = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    handleMessage(client, msg);
  });

  ws.on('close', () => {
    removeFromQueue(id);
    leaveCurrentRoom(client, true);
    clients.delete(id);
  });

  ws.on('error', () => {
    removeFromQueue(id);
    leaveCurrentRoom(client, true);
    clients.delete(id);
  });
});

function sendProfileState(client, extra = {}, persistDb = true) {
  const token = profileStore.encodeToken(client.profile);
  if (persistDb && dbStore.enabled) {
    void dbStore.upsertProfile(client.profile);
  }
  send(client.ws, {
    type: 'profile_state',
    profile: profileStore.publicProfile(client.profile),
    token,
    shop: profileStore.SHOP_ITEMS,
    ...extra,
  });
}

function handleMessage(client, msg) {
  const t = msg.type;

  if (t === 'ping') {
    send(client.ws, { type: 'pong', ts: Number(msg.ts || Date.now()) });
    return;
  }

  if (t === 'hello') {
    const rawName = sanitizeText(msg.name, 18, '');
    const loaded = profileStore.loadOrCreate(msg.profile_token, rawName);
    const finalizeHello = (prof, tamperedFlag, replayedFlag) => {
      client.profile = prof;
      if (rawName) {
        client.profile.name = rawName;
      } else if (!client.profile.name) {
        client.profile.name = 'Jogador';
      }
      client.name = client.profile.name;
      sendProfileState(client, { tampered: tamperedFlag, replayed: replayedFlag });
      send(client.ws, { type: 'rooms_list', rooms: getRoomList() });
      send(client.ws, { type: 'queue_count', count: matchQueue.length });
    };
    if (dbStore.enabled && msg.profile_token && !loaded.tampered && !loaded.replayed) {
      dbStore.getProfile(loaded.profile.id).then((dbRow) => {
        if (dbRow && Number(dbRow.rev) > Number(loaded.profile.rev)) {
          // Cross-restart anti-replay: reject older token than authoritative Postgres row
          finalizeHello(profileStore.createFreshProfile(rawName), false, true);
          return;
        }
        finalizeHello(loaded.profile, loaded.tampered, loaded.replayed);
      }).catch(() => {
        finalizeHello(loaded.profile, loaded.tampered, loaded.replayed);
      });
      return;
    }
    finalizeHello(loaded.profile, loaded.tampered, loaded.replayed);
    return;
  }

  if (t === 'get_leaderboard') {
    if (!rateLimitOk(client, 'lb', 500)) return;
    dbStore.getLeaderboard(20).then((rows) => {
      send(client.ws, {
        type: 'leaderboard_data',
        enabled: dbStore.enabled,
        rows,
        self_id: client.profile.id,
        self_tag: client.profile.tag || dbStore.deriveTag(client.profile.id),
      });
    }).catch(() => {
      send(client.ws, {
        type: 'leaderboard_data',
        enabled: dbStore.enabled,
        rows: [],
        self_id: client.profile.id,
        self_tag: client.profile.tag || dbStore.deriveTag(client.profile.id),
      });
    });
    return;
  }

  if (t === 'get_player_card') {
    if (!rateLimitOk(client, 'pcard', 250)) return;
    const targetId = sanitizeText(msg.id, 32, '');
    if (!targetId) return;
    // Allow viewing self even if DB is offline!
    if (targetId === client.profile.id && !dbStore.enabled) {
      send(client.ws, {
        type: 'player_card',
        card: {
          id: client.profile.id,
          name: client.profile.name || 'Jogador',
          tag: client.profile.tag || dbStore.deriveTag(client.profile.id),
          avatar: client.profile.avatar || 'osmar',
          felt: client.profile.felt || 'verde',
          cue: client.profile.cue || 'classico',
          wins: client.profile.wins,
          losses: client.profile.losses,
          win_rate: dbStore.calcWinRate(client.profile.wins, client.profile.losses),
          tier: dbStore.computeTier(client.profile.wins),
          best_streak: client.profile.best_streak,
          chips: client.profile.chips,
        },
      });
      return;
    }
    dbStore.getPublicCard(targetId).then((card) => {
      send(client.ws, { type: 'player_card', card });
    }).catch(() => {
      send(client.ws, { type: 'player_card', card: null });
    });
    return;
  }

  if (t === 'queue_join') {
    if (!rateLimitOk(client, 'queue', 400)) return;
    const safeBet = Math.max(0, Math.min(500, Number.isFinite(Number(msg.bet)) ? Math.round(Number(msg.bet)) : 0));
    if (safeBet > 0 && client.profile.chips < safeBet) {
      send(client.ws, { type: 'join_error', message: `Você precisa de ${safeBet} fichas para entrar na fila (tem ${client.profile.chips}).` });
      return;
    }
    const fastMode = Boolean(msg.fast_mode);
    const rules = safeRules(msg.rules);
    leaveCurrentRoom(client, true);
    removeFromQueue(client.id);

    // Find another real waiting player on same bet (prefer matching fastMode)
    let matchIdx = matchQueue.findIndex((q) => q.bet === safeBet && q.fastMode === fastMode && clients.has(q.clientId) && q.clientId !== client.id);
    if (matchIdx === -1) {
      matchIdx = matchQueue.findIndex((q) => q.bet === safeBet && clients.has(q.clientId) && q.clientId !== client.id);
    }
    if (matchIdx !== -1) {
      const [otherEntry] = matchQueue.splice(matchIdx, 1);
      const other = clients.get(otherEntry.clientId);
      if (other && other.ws.readyState === 1 && (safeBet === 0 || other.profile.chips >= safeBet)) {
        const code = generateRoomCode();
        const room = {
          code,
          name: `Fila #${code}`,
          mode: 'pvp',
          passwordHash: null,
          players: [
            { id: other.id, name: other.name, avatar: other.profile.avatar },
            { id: client.id, name: client.name, avatar: client.profile.avatar },
          ],
          inMatch: true,
          matchSettled: false,
          series: [0, 0],
          rules: otherEntry.rules || rules,
          felt: other.profile.felt || 'verde',
          cue: other.profile.cue || 'classico',
          bet: safeBet,
          fastMode: otherEntry.fastMode || fastMode,
          seed: crypto.randomInt(1, 2147483000),
          createdAt: Date.now(),
        };
        rooms.set(code, room);
        other.roomCode = code;
        client.roomCode = code;
        const pub = publicRoom(room);
        send(other.ws, { type: 'queue_status', searching: false, matched: true });
        send(client.ws, { type: 'queue_status', searching: false, matched: true });
        send(other.ws, { type: 'room_joined', room: pub, seat: 0 });
        send(client.ws, { type: 'room_joined', room: pub, seat: 1 });
        startMatchLog(room, 'matchmaking');
        broadcastRoom(room, {
          type: 'match_started',
          room: pub,
          seed: room.seed,
          rules: room.rules,
          felt: room.felt,
          cue: room.cue,
          bet: room.bet,
          fast_mode: room.fastMode,
        });
        broadcastQueueCount();
        broadcastRoomList();
        return;
      }
    }

    matchQueue.push({
      clientId: client.id,
      bet: safeBet,
      fastMode,
      rules,
      joinedAt: Date.now(),
    });
    send(client.ws, { type: 'queue_status', searching: true, bet: safeBet, count: matchQueue.length });
    broadcastQueueCount();
    return;
  }

  if (t === 'queue_leave') {
    removeFromQueue(client.id);
    send(client.ws, { type: 'queue_status', searching: false, count: matchQueue.length });
    return;
  }

  if (t === 'set_name') {
    client.name = sanitizeText(msg.name, 18, 'Jogador');
    client.profile.name = client.name;
    profileStore.bump(client.profile);
    sendProfileState(client);
    if (client.roomCode) {
      const room = rooms.get(client.roomCode);
      if (room) {
        const seat = seatOf(room, client.id);
        if (seat !== -1 && room.players[seat]) {
          room.players[seat].name = client.name;
          if (dbStore.enabled) {
          const p0 = room.players[0] ? clients.get(room.players[0].id) : null;
          const p1 = room.players[1] ? clients.get(room.players[1].id) : null;
          const winnerClient = winSeat === 0 ? p0 : p1;
          const loserClient = winSeat === 0 ? p1 : p0;
          void dbStore.recordMatch({
            id: room.activeMatchLog ? room.activeMatchLog.id : makeMatchId(),
            room_code: room.code,
            mode: 'pvp',
            winner_id: winnerClient ? winnerClient.profile.id : null,
            loser_id: loserClient ? loserClient.profile.id : null,
            bet: room.bet,
            shots_count: room.activeMatchLog ? room.activeMatchLog.shots_count : 0,
            skills_count: room.activeMatchLog ? room.activeMatchLog.skills_count : 0,
          });
        }
        broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
          broadcastRoomList();
        }
      }
    }
    return;
  }

  if (t === 'set_tutorial_seen') {
    if (!client.profile.tutorial_seen) {
      client.profile.tutorial_seen = true;
      profileStore.bump(client.profile);
      sendProfileState(client);
    }
    return;
  }

  if (t === 'set_loadout') {
    const felt = typeof msg.felt === 'string' ? msg.felt : null;
    const cue = typeof msg.cue === 'string' ? msg.cue : null;
    const avatar = typeof msg.avatar === 'string' ? msg.avatar : null;
    profileStore.setLoadout(client.profile, felt, cue, avatar);
    sendProfileState(client);
    if (client.roomCode) {
      const room = rooms.get(client.roomCode);
      if (room) {
        const seat = seatOf(room, client.id);
        if (seat !== -1 && room.players[seat]) {
          room.players[seat].avatar = client.profile.avatar;
          if (dbStore.enabled) {
          const p0 = room.players[0] ? clients.get(room.players[0].id) : null;
          const p1 = room.players[1] ? clients.get(room.players[1].id) : null;
          const winnerClient = winSeat === 0 ? p0 : p1;
          const loserClient = winSeat === 0 ? p1 : p0;
          void dbStore.recordMatch({
            id: room.activeMatchLog ? room.activeMatchLog.id : makeMatchId(),
            room_code: room.code,
            mode: 'pvp',
            winner_id: winnerClient ? winnerClient.profile.id : null,
            loser_id: loserClient ? loserClient.profile.id : null,
            bet: room.bet,
            shots_count: room.activeMatchLog ? room.activeMatchLog.shots_count : 0,
            skills_count: room.activeMatchLog ? room.activeMatchLog.skills_count : 0,
          });
        }
        broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
          broadcastRoomList();
        }
      }
    }
    return;
  }

  if (t === 'buy_item') {
    if (!rateLimitOk(client, 'buy', 180)) return;
    const category = String(msg.category || '');
    const id = String(msg.id || '');
    const res = profileStore.buyItem(client.profile, category, id);
    sendProfileState(client, { shop_result: res });
    if (res.ok && category === 'avatar' && client.roomCode) {
      const room = rooms.get(client.roomCode);
      if (room) {
        const seat = seatOf(room, client.id);
        if (seat !== -1 && room.players[seat]) {
          room.players[seat].avatar = client.profile.avatar;
          if (dbStore.enabled) {
          const p0 = room.players[0] ? clients.get(room.players[0].id) : null;
          const p1 = room.players[1] ? clients.get(room.players[1].id) : null;
          const winnerClient = winSeat === 0 ? p0 : p1;
          const loserClient = winSeat === 0 ? p1 : p0;
          void dbStore.recordMatch({
            id: room.activeMatchLog ? room.activeMatchLog.id : makeMatchId(),
            room_code: room.code,
            mode: 'pvp',
            winner_id: winnerClient ? winnerClient.profile.id : null,
            loser_id: loserClient ? loserClient.profile.id : null,
            bet: room.bet,
            shots_count: room.activeMatchLog ? room.activeMatchLog.shots_count : 0,
            skills_count: room.activeMatchLog ? room.activeMatchLog.skills_count : 0,
          });
        }
        broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
        }
      }
    }
    return;
  }

  if (t === 'claim_daily') {
    if (!rateLimitOk(client, 'daily', 400)) return;
    const res = profileStore.claimDaily(client.profile);
    sendProfileState(client, { daily_result: res });
    return;
  }

  if (t === 'claim_rescue') {
    if (!rateLimitOk(client, 'rescue', 400)) return;
    const res = profileStore.claimRescue(client.profile);
    sendProfileState(client, { rescue_result: res });
    return;
  }

  if (t === 'start_bot_match') {
    const res = profileStore.startBotMatch(client.profile, msg.bot_level, msg.bet);
    send(client.ws, { type: 'bot_match_ack', ...res });
    return;
  }

  if (t === 'finish_bot_match') {
    const res = profileStore.finishBotMatch(client.profile, String(msg.match_token || ''), Boolean(msg.won));
    if (res.ok) {
      sendProfileState(client, { match_reward: { delta: res.delta, won: Boolean(msg.won), is_bot: true } });
    } else {
      send(client.ws, { type: 'bot_match_error', reason: res.reason });
    }
    return;
  }

  if (t === 'list_rooms') {
    send(client.ws, { type: 'rooms_list', rooms: getRoomList() });
    return;
  }

  if (t === 'create_room') {
    if (!rateLimitOk(client, 'create', 500)) return;
    if (rooms.size >= MAX_ROOMS) {
      send(client.ws, { type: 'join_error', message: 'Servidor cheio no momento. Tente em instantes.' });
      return;
    }
    removeFromQueue(client.id);
    leaveCurrentRoom(client, true);
    const mode = 'pvp';
    const isPrivate = Boolean(msg.private);
    const rawPw = sanitizeText(msg.password, 40, '');
    if (isPrivate && !rawPw) {
      send(client.ws, { type: 'join_error', message: 'Digite uma senha para criar sala privada.' });
      return;
    }
    const safeBet = Math.max(0, Math.min(500, Number.isFinite(Number(msg.bet)) ? Math.round(Number(msg.bet)) : 0));
    if (safeBet > 0 && client.profile.chips < safeBet) {
      send(client.ws, { type: 'join_error', message: `Você precisa de ${safeBet} fichas para criar essa mesa (tem ${client.profile.chips}).` });
      return;
    }
    const code = generateRoomCode();
    const room = {
      code,
      name: sanitizeText(msg.name, 26, `Mesa de ${client.name}`),
      mode,
      passwordHash: isPrivate ? hashSecret(rawPw) : null,
      players: [{ id: client.id, name: client.name, avatar: client.profile.avatar }, null],
      inMatch: false,
      matchSettled: false,
      series: [0, 0],
      rules: safeRules(msg.rules),
      felt: profileStore.VALID_FELT_IDS.has(msg.felt) ? msg.felt : 'verde',
      cue: profileStore.VALID_CUE_IDS.has(msg.cue) ? msg.cue : 'classico',
      bet: safeBet,
      fastMode: Boolean(msg.fast_mode),
      seed: crypto.randomInt(1, 2147483000),
      createdAt: Date.now(),
    };
    rooms.set(code, room);
    client.roomCode = code;
    send(client.ws, { type: 'room_joined', room: publicRoom(room), seat: 0 });
    send(client.ws, {
      type: 'chat',
      sender: 'Sistema',
      text: `Sala #${code} criada! Compartilhe esse código com seu amigo.`,
      is_system: true,
    });
    broadcastRoomList();
    return;
  }

  if (t === 'join_room') {
    if (!rateLimitOk(client, 'join', 120)) {
      send(client.ws, { type: 'join_error', message: 'Aguarde um instante e tente novamente.' });
      return;
    }
    const code = sanitizeText(msg.code, 16, '').toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      send(client.ws, { type: 'join_error', message: `Sala #${code || '?'} não encontrada.` });
      return;
    }
    if (seatOf(room, client.id) !== -1) {
      send(client.ws, { type: 'room_joined', room: publicRoom(room), seat: seatOf(room, client.id) });
      return;
    }
    if (room.mode === 'bot') {
      send(client.ws, { type: 'join_error', message: 'Essa sala está em modo contra Bot.' });
      return;
    }
    if (room.players[0] && room.players[1]) {
      send(client.ws, { type: 'join_error', message: 'Essa sala já está cheia (2/2).' });
      return;
    }
    if (!passwordMatches(room.passwordHash, msg.password || '')) {
      send(client.ws, { type: 'join_error', message: 'Senha incorreta!' });
      return;
    }
    if (room.bet > 0 && client.profile.chips < room.bet) {
      send(client.ws, { type: 'join_error', message: `Você precisa de ${room.bet} fichas para entrar nesta mesa (tem ${client.profile.chips}).` });
      return;
    }

    removeFromQueue(client.id);
    leaveCurrentRoom(client, true);
    const seat = room.players[0] ? 1 : 0;
    room.players[seat] = { id: client.id, name: client.name, avatar: client.profile.avatar };
    room.series = [0, 0];
    client.roomCode = room.code;

    const pub = publicRoom(room);
    send(client.ws, { type: 'room_joined', room: pub, seat });
    broadcastRoom(room, { type: 'room_updated', room: pub, joined_name: client.name }, client.id);
    broadcastRoom(room, {
      type: 'chat',
      sender: 'Sistema',
      text: `${client.name} entrou na sala #${room.code}!`,
      is_system: true,
    });
    broadcastRoomList();
    return;
  }

  if (t === 'leave_room') {
    leaveCurrentRoom(client, false);
    return;
  }

  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  if (!room) {
    client.roomCode = null;
    return;
  }
  const seat = seatOf(room, client.id);
  if (seat === -1) return;

  if (t === 'update_room') {
    if (seat !== 0) return;
    if (msg.rules) room.rules = safeRules(msg.rules);
    if (profileStore.VALID_FELT_IDS.has(msg.felt)) room.felt = msg.felt;
    if (profileStore.VALID_CUE_IDS.has(msg.cue)) room.cue = msg.cue;
    if (Number.isFinite(Number(msg.bet))) room.bet = Math.max(0, Math.min(500, Math.round(Number(msg.bet))));
    if (typeof msg.fast_mode === 'boolean') room.fastMode = msg.fast_mode;
    room.mode = 'pvp';
    broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
    broadcastRoomList();
    return;
  }

  if (t === 'start_match' || t === 'rematch') {
    if (seat !== 0) {
      send(client.ws, { type: 'join_error', message: 'Só o dono da sala pode iniciar a partida.' });
      return;
    }
    if (room.mode === 'pvp' && (!room.players[0] || !room.players[1])) {
      send(client.ws, { type: 'join_error', message: 'Aguarde um segundo jogador entrar na sala!' });
      return;
    }
    if (msg.rules) room.rules = safeRules(msg.rules);
    if (profileStore.VALID_FELT_IDS.has(msg.felt)) room.felt = msg.felt;
    if (profileStore.VALID_CUE_IDS.has(msg.cue)) room.cue = msg.cue;
    if (Number.isFinite(Number(msg.bet))) room.bet = Math.max(0, Math.min(500, Math.round(Number(msg.bet))));
    if (typeof msg.fast_mode === 'boolean') room.fastMode = msg.fast_mode;

    // Validate both players can cover the room bet before starting!
    if (room.bet > 0) {
      const c0 = room.players[0] ? clients.get(room.players[0].id) : null;
      const c1 = room.players[1] ? clients.get(room.players[1].id) : null;
      if (c0 && c0.profile.chips < room.bet) {
        send(client.ws, { type: 'join_error', message: `${c0.name} não tem ${room.bet} fichas (tem ${c0.profile.chips}).` });
        return;
      }
      if (c1 && c1.profile.chips < room.bet) {
        send(client.ws, { type: 'join_error', message: `${c1.name} não tem ${room.bet} fichas (tem ${c1.profile.chips}).` });
        return;
      }
    }

    room.inMatch = true;
    room.matchSettled = false;
    room.seed = crypto.randomInt(1, 2147483000);
    startMatchLog(room, t);
    broadcastRoom(room, {
      type: 'match_started',
      room: publicRoom(room),
      seed: room.seed,
      rules: room.rules,
      felt: room.felt,
      cue: room.cue,
      bet: room.bet,
      fast_mode: room.fastMode,
    });
    broadcastRoomList();
    return;
  }

  if (t === 'chat') {
    if (!rateLimitOk(client, 'chat', 250)) return;
    const text = sanitizeText(msg.text, 120, '');
    if (!text) return;
    broadcastRoom(room, {
      type: 'chat',
      sender: client.name,
      text,
      seat,
      is_system: false,
    });
    return;
  }

  if (t === 'aim') {
    if (!rateLimitOk(client, 'aim', 45)) return;
    const dir = msg.dir;
    if (!Array.isArray(dir) || dir.length !== 2) return;
    const x = Number(dir[0]);
    const y = Number(dir[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    broadcastRoom(room, { type: 'remote_aim', dir: [x, y], seat }, client.id);
    return;
  }

  if (t === 'shot') {
    if (!rateLimitOk(client, 'shot', 250)) return;
    const dir = Array.isArray(msg.dir) && msg.dir.length === 2 ? [Number(msg.dir[0]), Number(msg.dir[1])] : null;
    const spin = Array.isArray(msg.spin) && msg.spin.length === 2 ? [Number(msg.spin[0]), Number(msg.spin[1])] : [0, 0];
    const power = Number(msg.power);
    const elev = Number(msg.elev || 0);
    if (!dir || !Number.isFinite(dir[0]) || !Number.isFinite(dir[1]) || !Number.isFinite(power)) return;
    const shotSeed = Number.isFinite(Number(msg.shot_seed)) ? Math.floor(Number(msg.shot_seed)) : crypto.randomInt(1, 2147483000);
    const shotSeq = Number.isFinite(Number(msg.shot_seq)) ? Math.max(0, Math.floor(Number(msg.shot_seq))) : 0;
    const preBalls = sanitizeBallSnapshot(msg.pre_balls);
    const payload = {
      type: 'remote_shot',
      dir,
      power: Math.max(0.05, Math.min(1, power)),
      spin: [Math.max(-1, Math.min(1, spin[0] || 0)), Math.max(-1, Math.min(1, spin[1] || 0))],
      elev: Math.max(0, Math.min(45, Number.isFinite(elev) ? elev : 0)),
      shot_seed: shotSeed,
      shot_seq: shotSeq,
      seat,
    };
    if (preBalls) payload.pre_balls = preBalls;
    if (room.activeMatchLog) room.activeMatchLog.shots_count += 1;
    recordMatchEvent(room, 'shot', {
      seat,
      shot_seq: shotSeq,
      shot_seed: shotSeed,
      dir: payload.dir,
      power: payload.power,
      spin: payload.spin,
      elev: payload.elev,
      pre_balls_count: preBalls ? preBalls.length : 0,
    });
    broadcastRoom(room, payload, client.id);
    return;
  }

  if (t === 'ball_in_hand') {
    if (!rateLimitOk(client, 'bih', 45)) return;
    const pos = Array.isArray(msg.pos) && msg.pos.length === 2 ? [Number(msg.pos[0]), Number(msg.pos[1])] : null;
    if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;
    broadcastRoom(room, { type: 'remote_ball_in_hand', pos, seat }, client.id);
    return;
  }

  if (t === 'skill_use') {
    if (!rateLimitOk(client, 'skill', 200)) return;
    const slot = Math.max(0, Math.min(1, Number(msg.slot || 0)));
    const safeSkillId = (typeof msg.skill_id === 'string' && ALLOWED_SKILLS.has(msg.skill_id)) ? msg.skill_id : '';
    let safeBeerPos = null;
    if ((safeSkillId === 'cerveja' || safeSkillId === 'fantasma') && Array.isArray(msg.beer_pos) && msg.beer_pos.length === 2) {
      const bx = Number(msg.beer_pos[0]);
      const by = Number(msg.beer_pos[1]);
      if (Number.isFinite(bx) && Number.isFinite(by)) {
        safeBeerPos = [Math.max(-0.6, Math.min(0.6, bx)), Math.max(-0.36, Math.min(0.36, by))];
      }
    }
    const payload = { type: 'remote_skill', slot, seat };
    // Authoritative Host (seat 0) needs Guest's cast skill_id so physics/state_sync stay exact.
    // Guest (seat 1) NEVER receives Host's skill_id until Guest's own turn begins via state_sync!
    if (seat === 1 && safeSkillId) {
      payload.skill_id = safeSkillId;
      if (safeBeerPos) payload.beer_pos = safeBeerPos;
    }
    if (room.activeMatchLog) room.activeMatchLog.skills_count += 1;
    recordMatchEvent(room, 'skill_use', {
      seat,
      slot,
      skill_id: safeSkillId || 'unknown',
      beer_pos: safeBeerPos,
    });
    broadcastRoom(room, payload, client.id);
    return;
  }

  if (t === 'edigar') {
    if (!rateLimitOk(client, 'edigar', 350)) return;
    recordMatchEvent(room, 'edigar', { seat });
    broadcastRoom(room, { type: 'remote_edigar', seat }, client.id);
    return;
  }

  if (t === 'slap') {
    if (!rateLimitOk(client, 'slap', 350)) return;
    const jolt = Number(msg.jolt_ang || 0);
    const seed = Number.isFinite(Number(msg.seed)) ? Math.floor(Number(msg.seed)) : crypto.randomInt(1, 2147483000);
    const safeJolt = Math.max(-0.5, Math.min(0.5, Number.isFinite(jolt) ? jolt : 0));
    if (room.activeMatchLog) room.activeMatchLog.slaps_count += 1;
    recordMatchEvent(room, 'slap', { seat, jolt_ang: safeJolt, seed });
    broadcastRoom(room, {
      type: 'remote_slap',
      jolt_ang: safeJolt,
      seed,
      seat,
    }, client.id);
    return;
  }

  if (t === 'taunt') {
    if (!rateLimitOk(client, 'taunt', 220)) return;
    const tauntId = String(msg.id || '');
    if (!ALLOWED_TAUNTS.has(tauntId)) return;
    recordMatchEvent(room, 'taunt', { seat, id: tauntId });
    broadcastRoom(room, { type: 'remote_taunt', id: tauntId, seat }, client.id);
    return;
  }

  if (t === 'sync_report') {
    if (seat !== 1) return;
    if (!rateLimitOk(client, 'sync_rep', 80)) return;
    const rep = sanitizeSyncReport(msg.report);
    const entry = room.activeMatchLog;
    if (entry) {
      entry.sync_reports += 1;
      if (rep.max_delta > entry.max_ball_delta) entry.max_ball_delta = rep.max_delta;
      if (rep.pocket_diffs.length > 0) entry.pocket_diff_count += rep.pocket_diffs.length;
      if (rep.is_desync) entry.desync_count += 1;
      recordMatchEvent(room, 'sync_report', { seat, ...rep });
      if (rep.is_desync) {
        console.log('[DESYNC]', JSON.stringify({
          id: entry.id,
          room: entry.room_code,
          shot_seq: rep.shot_seq,
          max_delta: rep.max_delta,
          worst_ball: rep.worst_ball,
          pocket_diffs: rep.pocket_diffs,
          turn_mismatch: rep.turn_mismatch,
          turn_local: rep.turn_local,
          turn_host: rep.turn_host,
          curse_mismatch: rep.curse_mismatch,
          curses_local: rep.curses_local,
          curses_host: rep.curses_host,
          skill_count_mismatch: rep.skill_count_mismatch,
          beer_mismatch: rep.beer_mismatch,
          local_was_rolling: rep.local_was_rolling,
          fps_hint: rep.fps_hint,
        }));
      }
    }
    return;
  }

  if (t === 'state_sync') {
    // Only the room host sends authoritative table snapshot after each shot
    if (seat !== 0) return;
    if (!msg.state || typeof msg.state !== 'object') return;
    const st = msg.state;
    const pocketedIds = Array.isArray(st.balls)
      ? st.balls.filter((b) => b && b.pocketed).map((b) => Number(b.id))
      : [];
    recordMatchEvent(room, 'state_sync', {
      shot_seq: Number(st.shot_seq || 0),
      current_player: Number(st.current_player),
      game_over: Boolean(st.game_over),
      winner: st.winner,
      pocketed_ids: pocketedIds,
      skill_counts: Array.isArray(st.player_skills) ? st.player_skills.map((a) => (Array.isArray(a) ? a.length : 0)) : [],
      active_curses: Array.isArray(st.active_curses) ? st.active_curses : [],
      beer_active: Boolean(st.beer_active),
    });
    if (st.game_over && !room.matchSettled) {
      room.inMatch = false;
      room.matchSettled = true;
      const winSeat = Number.isInteger(Number(st.winner)) ? Number(st.winner) : -1;
      if (winSeat === 0 || winSeat === 1) {
        if (!Array.isArray(room.series)) room.series = [0, 0];
        room.series[winSeat] += 1;
        for (let s = 0; s < 2; s++) {
          const pInfo = room.players[s];
          const pc = pInfo ? clients.get(pInfo.id) : null;
          if (!pc) continue;
          const won = (s === winSeat);
          const delta = profileStore.applyMatchOutcome(pc.profile, won, room.bet, false);
          sendProfileState(pc, { match_reward: { delta, won, is_bot: false, series: room.series } });
        }
        if (dbStore.enabled) {
          const p0 = room.players[0] ? clients.get(room.players[0].id) : null;
          const p1 = room.players[1] ? clients.get(room.players[1].id) : null;
          const winnerClient = winSeat === 0 ? p0 : p1;
          const loserClient = winSeat === 0 ? p1 : p0;
          void dbStore.recordMatch({
            id: room.activeMatchLog ? room.activeMatchLog.id : makeMatchId(),
            room_code: room.code,
            mode: 'pvp',
            winner_id: winnerClient ? winnerClient.profile.id : null,
            loser_id: loserClient ? loserClient.profile.id : null,
            bet: room.bet,
            shots_count: room.activeMatchLog ? room.activeMatchLog.shots_count : 0,
            skills_count: room.activeMatchLog ? room.activeMatchLog.skills_count : 0,
          });
        }
        broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
      }
      endMatchLog(room, 'game_over', winSeat >= 0 ? winSeat : null);
    }
    const targetClient = room.players[1] ? clients.get(room.players[1].id) : null;
    if (targetClient && targetClient.ws.readyState === 1) {
      send(targetClient.ws, {
        type: 'remote_state',
        state: maskStateForSeat(st, 1),
      });
    }
    return;
  }
}

// Keep Render WebSocket connections healthy & clean up dropped players
const heartbeat = setInterval(() => {
  for (const client of clients.values()) {
    if (!client.isAlive) {
      leaveCurrentRoom(client, true);
      clients.delete(client.id);
      try {
        client.ws.terminate();
      } catch {
        // ignore
      }
      continue;
    }
    client.isAlive = false;
    try {
      client.ws.ping();
    } catch {
      // ignore
    }
  }
}, HEARTBEAT_MS);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Sinuca de Boteco server listening on http://0.0.0.0:${PORT}`);
});
