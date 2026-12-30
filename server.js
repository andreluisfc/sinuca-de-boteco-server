'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_ROOMS = 100;
const MAX_PAYLOAD = 64 * 1024;
const HEARTBEAT_MS = 25000;
const ALLOWED_TAUNTS = new Set(['laugh', 'horn', 'ihhh', 'clap', 'chicken', 'boo']);
const ALLOWED_SKILLS = new Set([
  'astigmatismo', 'vesgueira', 'parkinson', 'miopia', 'cachaca',
  'daltonismo', 'ventilador', 'apagao', 'borracha', 'soluco', 'cerveja',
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
      uptime_s: Math.floor(process.uptime()),
    }));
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
    leaveCurrentRoom(client, true);
    clients.delete(id);
  });

  ws.on('error', () => {
    leaveCurrentRoom(client, true);
    clients.delete(id);
  });
});

function handleMessage(client, msg) {
  const t = msg.type;

  if (t === 'ping') {
    send(client.ws, { type: 'pong', ts: Number(msg.ts || Date.now()) });
    return;
  }

  if (t === 'hello' || t === 'set_name') {
    client.name = sanitizeText(msg.name, 18, 'Jogador');
    if (client.roomCode) {
      const room = rooms.get(client.roomCode);
      if (room) {
        const seat = seatOf(room, client.id);
        if (seat !== -1 && room.players[seat]) {
          room.players[seat].name = client.name;
          broadcastRoom(room, { type: 'room_updated', room: publicRoom(room) });
          broadcastRoomList();
        }
      }
    }
    if (t === 'hello') {
      send(client.ws, { type: 'rooms_list', rooms: getRoomList() });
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
    leaveCurrentRoom(client, true);
    const mode = 'pvp';
    const isPrivate = Boolean(msg.private);
    const rawPw = sanitizeText(msg.password, 40, '');
    if (isPrivate && !rawPw) {
      send(client.ws, { type: 'join_error', message: 'Digite uma senha para criar sala privada.' });
      return;
    }
    const code = generateRoomCode();
    const room = {
      code,
      name: sanitizeText(msg.name, 26, `Mesa de ${client.name}`),
      mode,
      passwordHash: isPrivate ? hashSecret(rawPw) : null,
      players: [{ id: client.id, name: client.name }, null],
      inMatch: false,
      rules: safeRules(msg.rules),
      felt: ['verde', 'vinho', 'azul'].includes(msg.felt) ? msg.felt : 'verde',
      cue: ['classico', 'ouro', 'brasil'].includes(msg.cue) ? msg.cue : 'classico',
      bet: Math.max(0, Math.min(500, Number.isFinite(Number(msg.bet)) ? Math.round(Number(msg.bet)) : 0)),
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

    leaveCurrentRoom(client, true);
    const seat = room.players[0] ? 1 : 0;
    room.players[seat] = { id: client.id, name: client.name };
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
    if (['verde', 'vinho', 'azul'].includes(msg.felt)) room.felt = msg.felt;
    if (['classico', 'ouro', 'brasil'].includes(msg.cue)) room.cue = msg.cue;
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
    if (['verde', 'vinho', 'azul'].includes(msg.felt)) room.felt = msg.felt;
    if (['classico', 'ouro', 'brasil'].includes(msg.cue)) room.cue = msg.cue;
    if (Number.isFinite(Number(msg.bet))) room.bet = Math.max(0, Math.min(500, Math.round(Number(msg.bet))));
    if (typeof msg.fast_mode === 'boolean') room.fastMode = msg.fast_mode;

    room.inMatch = true;
    room.seed = crypto.randomInt(1, 2147483000);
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
    const payload = { type: 'remote_skill', slot, seat };
    // Authoritative Host (seat 0) needs Guest's cast skill_id so physics/state_sync stay exact.
    // Guest (seat 1) NEVER receives Host's skill_id until Guest's own turn begins via state_sync!
    if (seat === 1 && typeof msg.skill_id === 'string' && ALLOWED_SKILLS.has(msg.skill_id)) {
      payload.skill_id = msg.skill_id;
      if (msg.skill_id === 'cerveja' && Array.isArray(msg.beer_pos) && msg.beer_pos.length === 2) {
        const bx = Number(msg.beer_pos[0]);
        const by = Number(msg.beer_pos[1]);
        if (Number.isFinite(bx) && Number.isFinite(by)) {
          payload.beer_pos = [Math.max(-0.5, Math.min(0.5, bx)), Math.max(-0.32, Math.min(0.32, by))];
        }
      }
    }
    broadcastRoom(room, payload, client.id);
    return;
  }

  if (t === 'edigar') {
    if (!rateLimitOk(client, 'edigar', 350)) return;
    broadcastRoom(room, { type: 'remote_edigar', seat }, client.id);
    return;
  }

  if (t === 'slap') {
    if (!rateLimitOk(client, 'slap', 350)) return;
    const jolt = Number(msg.jolt_ang || 0);
    const seed = Number.isFinite(Number(msg.seed)) ? Math.floor(Number(msg.seed)) : crypto.randomInt(1, 2147483000);
    broadcastRoom(room, {
      type: 'remote_slap',
      jolt_ang: Math.max(-0.5, Math.min(0.5, Number.isFinite(jolt) ? jolt : 0)),
      seed,
      seat,
    }, client.id);
    return;
  }

  if (t === 'taunt') {
    if (!rateLimitOk(client, 'taunt', 220)) return;
    const tauntId = String(msg.id || '');
    if (!ALLOWED_TAUNTS.has(tauntId)) return;
    broadcastRoom(room, { type: 'remote_taunt', id: tauntId, seat }, client.id);
    return;
  }

  if (t === 'state_sync') {
    // Only the room host sends authoritative table snapshot after each shot
    if (seat !== 0) return;
    if (!msg.state || typeof msg.state !== 'object') return;
    const targetClient = room.players[1] ? clients.get(room.players[1].id) : null;
    if (targetClient && targetClient.ws.readyState === 1) {
      send(targetClient.ws, {
        type: 'remote_state',
        state: maskStateForSeat(msg.state, 1),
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
