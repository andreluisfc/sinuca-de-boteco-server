'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');

const TEST_PORT = Number(process.env.TEST_PORT || 3499);
const TARGET_URL = process.env.TARGET_URL || '';

function waitForMsg(queue, predicate, label, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const idx = queue.findIndex(predicate);
      if (idx !== -1) {
        const [item] = queue.splice(idx, 1);
        resolve(item);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timeout waiting for ${label}. Got: ${JSON.stringify(queue.slice(-5))}`));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    ws.on('message', (data) => {
      try {
        queue.push(JSON.parse(data.toString('utf8')));
      } catch {
        // ignore
      }
    });
    ws.once('open', () => resolve({ ws, queue }));
    ws.once('error', reject);
  });
}

async function run() {
  let proc = null;
  let wsUrl = TARGET_URL;
  let httpUrl = '';

  if (!wsUrl) {
    httpUrl = `http://127.0.0.1:${TEST_PORT}`;
    wsUrl = `ws://127.0.0.1:${TEST_PORT}/ws`;
    proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      env: { ...process.env, PORT: String(TEST_PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server failed to start')), 5000);
      proc.stdout.on('data', (d) => {
        if (d.toString().includes('listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.stderr.on('data', (d) => process.stderr.write(d));
    });
  } else {
    httpUrl = wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/ws$/, '');
  }

  let a = null;
  let b = null;
  try {
    // 1. Health check
    const healthRes = await fetch(`${httpUrl}/healthz`);
    assert.strictEqual(healthRes.status, 200, 'healthz must return 200');
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true, 'health.ok must be true');
    console.log('[OK] /healthz respondeu:', health);

    // 2. Connect two online players
    a = await connectClient(wsUrl);
    b = await connectClient(wsUrl);
    await waitForMsg(a.queue, (m) => m.type === 'welcome', 'welcome A');
    await waitForMsg(b.queue, (m) => m.type === 'welcome', 'welcome B');
    a.ws.send(JSON.stringify({ type: 'hello', name: 'André' }));
    b.ws.send(JSON.stringify({ type: 'hello', name: 'Parceiro' }));
    console.log('[OK] Dois jogadores conectados via WebSocket');

    // 3. Create password-protected room & verify password is NEVER leaked
    a.ws.send(JSON.stringify({
      type: 'create_room',
      name: 'Boteco Teste',
      mode: 'pvp',
      private: true,
      password: 'chope',
      rules: { aim_guide: true, ball_mode: 'normal', skills: true, edigar: true, slap: true, turn_timer: 20 },
    }));
    const created = await waitForMsg(a.queue, (m) => m.type === 'room_joined', 'room_joined A');
    const code = created.room.code;
    assert.strictEqual(created.seat, 0);
    assert.strictEqual(created.room.private, true);
    assert.strictEqual('password' in created.room, false, 'password must never leak');
    console.log(`[OK] Sala privada #${code} criada sem vazar senha`);

    // 4. Reject wrong password
    b.ws.send(JSON.stringify({ type: 'join_room', code, password: 'errada' }));
    const err = await waitForMsg(b.queue, (m) => m.type === 'join_error', 'join_error wrong password');
    assert.ok(err.message.toLowerCase().includes('senha'), 'should reject wrong password');
    console.log('[OK] Senha errada bloqueada pelo servidor');

    // 5. Accept right password
    await new Promise((r) => setTimeout(r, 200));
    b.ws.send(JSON.stringify({ type: 'join_room', code, password: 'chope' }));
    const joinedB = await waitForMsg(b.queue, (m) => m.type === 'room_joined', 'room_joined B');
    assert.strictEqual(joinedB.seat, 1);
    const updA = await waitForMsg(a.queue, (m) => m.type === 'room_updated' && m.room.players === 2, 'room_updated A');
    assert.strictEqual(updA.room.guest, 'Parceiro');
    console.log('[OK] Jogador 2 entrou com a senha certa');

    // 6. Start match
    a.ws.send(JSON.stringify({ type: 'start_match' }));
    const startA = await waitForMsg(a.queue, (m) => m.type === 'match_started', 'match_started A');
    const startB = await waitForMsg(b.queue, (m) => m.type === 'match_started', 'match_started B');
    assert.strictEqual(startA.seed, startB.seed, 'both players must share the same rack seed');
    console.log('[OK] Partida iniciada sincronizada (mesma semente da mesa)');

    // 7. Relay aim, shot, slap, taunt, chat, and secret skill
    a.ws.send(JSON.stringify({ type: 'aim', dir: [0.8, 0.6] }));
    const rAim = await waitForMsg(b.queue, (m) => m.type === 'remote_aim', 'remote_aim');
    assert.deepStrictEqual(rAim.dir, [0.8, 0.6]);

    a.ws.send(JSON.stringify({ type: 'shot', dir: [1, 0], power: 0.72, spin: [0.2, -0.3], elev: 12 }));
    const rShot = await waitForMsg(b.queue, (m) => m.type === 'remote_shot', 'remote_shot');
    assert.strictEqual(rShot.power, 0.72);

    a.ws.send(JSON.stringify({ type: 'skill_use', slot: 0, skill_id: 'vesgueira' }));
    const rSkill = await waitForMsg(b.queue, (m) => m.type === 'remote_skill', 'remote_skill');
    assert.strictEqual('skill_id' in rSkill, false, 'rival must NOT receive skill name!');

    a.ws.send(JSON.stringify({ type: 'slap', jolt_ang: 0.12, seed: 42 }));
    await waitForMsg(b.queue, (m) => m.type === 'remote_slap', 'remote_slap');

    b.ws.send(JSON.stringify({ type: 'taunt', id: 'boo' }));
    const rTaunt = await waitForMsg(a.queue, (m) => m.type === 'remote_taunt', 'remote_taunt');
    assert.strictEqual(rTaunt.id, 'boo');

    b.ws.send(JSON.stringify({ type: 'chat', text: 'Boa tacada!' }));
    const rChat = await waitForMsg(a.queue, (m) => m.type === 'chat' && !m.is_system, 'chat');
    assert.strictEqual(rChat.text, 'Boa tacada!');

    // 8. State sync masks opponent skill names!
    a.ws.send(JSON.stringify({
      type: 'state_sync',
      state: {
        current_player: 1,
        player_skills: [['cerveja', 'apagao'], ['soluco']],
      },
    }));
    const rState = await waitForMsg(b.queue, (m) => m.type === 'remote_state', 'remote_state');
    assert.deepStrictEqual(rState.state.player_skills[0], ['__secret__', '__secret__']);
    assert.deepStrictEqual(rState.state.player_skills[1], ['soluco']);
    console.log('[OK] Mira, tacada, tapa, vaia, chat, skill secreta e snapshot testados!');

    console.log('ALL_ONLINE_TESTS_PASSED');
  } finally {
    if (a) a.ws.close();
    if (b) b.ws.close();
    if (proc) proc.kill();
  }
}

run().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
