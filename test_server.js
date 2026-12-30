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

    a.ws.send(JSON.stringify({
      type: 'shot', dir: [1, 0], power: 0.72, spin: [0.2, -0.3], elev: 12,
      shot_seed: 99123, shot_seq: 1,
      pre_balls: [{ id: 0, x: -0.66, y: 0.0, pocketed: false }, { id: 1, x: 0.61, y: 0.0, pocketed: false }],
    }));
    const rShot = await waitForMsg(b.queue, (m) => m.type === 'remote_shot', 'remote_shot');
    assert.strictEqual(rShot.power, 0.72);
    assert.strictEqual(rShot.shot_seed, 99123, 'shot_seed must relay unchanged');
    assert.strictEqual(rShot.shot_seq, 1, 'shot_seq must relay unchanged');
    assert.strictEqual(rShot.pre_balls.length, 2, 'pre_balls must relay');

    // Host -> Guest skill_use must NEVER leak skill_id!
    a.ws.send(JSON.stringify({ type: 'skill_use', slot: 0, skill_id: 'vesgueira' }));
    const rSkill = await waitForMsg(b.queue, (m) => m.type === 'remote_skill', 'remote_skill');
    assert.strictEqual('skill_id' in rSkill, false, 'guest must NOT receive host skill name!');

    // Guest -> Host skill_use sends exact skill_id & beer_pos so Host simulation stays authoritative!
    await new Promise((r) => setTimeout(r, 250));
    b.ws.send(JSON.stringify({ type: 'skill_use', slot: 0, skill_id: 'cerveja', beer_pos: [0.12, -0.08] }));
    const rGuestSkill = await waitForMsg(a.queue, (m) => m.type === 'remote_skill' && m.seat === 1, 'remote_skill guest->host');
    assert.strictEqual(rGuestSkill.skill_id, 'cerveja', 'authoritative host must receive guest exact skill_id');
    assert.deepStrictEqual(rGuestSkill.beer_pos, [0.12, -0.08], 'beer_pos must relay to host');

    a.ws.send(JSON.stringify({ type: 'slap', jolt_ang: 0.12, seed: 42 }));
    const rSlap = await waitForMsg(b.queue, (m) => m.type === 'remote_slap', 'remote_slap');
    assert.strictEqual(rSlap.seed, 42, 'slap seed must relay unchanged');

    b.ws.send(JSON.stringify({ type: 'taunt', id: 'boo' }));
    const rTaunt = await waitForMsg(a.queue, (m) => m.type === 'remote_taunt', 'remote_taunt');
    assert.strictEqual(rTaunt.id, 'boo');

    b.ws.send(JSON.stringify({ type: 'chat', text: 'Boa tacada!' }));
    const rChat = await waitForMsg(a.queue, (m) => m.type === 'chat' && !m.is_system, 'chat');
    assert.strictEqual(rChat.text, 'Boa tacada!');

    // 8a. While it's Host's turn (0), Guest's queued curses MUST stay hidden!
    a.ws.send(JSON.stringify({
      type: 'state_sync',
      state: {
        shot_seq: 1,
        current_player: 0,
        player_skills: [['cerveja', 'apagao'], ['soluco']],
        active_curses: [[], ['vesgueira']],
        beer_active: true,
      },
    }));
    const rStateHidden = await waitForMsg(b.queue, (m) => m.type === 'remote_state' && m.state.shot_seq === 1, 'remote_state hidden');
    assert.deepStrictEqual(rStateHidden.state.player_skills[0], ['__secret__', '__secret__']);
    assert.deepStrictEqual(rStateHidden.state.player_skills[1], ['soluco']);
    assert.deepStrictEqual(rStateHidden.state.active_curses[1], [], 'queued curses must be hidden until victim turn');
    assert.strictEqual(rStateHidden.state.beer_active, false, 'queued beer must stay hidden until victim turn');

    // 8b. Once it becomes Guest's turn (1), Guest's real curse names MUST be revealed!
    a.ws.send(JSON.stringify({
      type: 'state_sync',
      state: {
        shot_seq: 2,
        current_player: 1,
        player_skills: [['apagao'], ['soluco']],
        active_curses: [['parkinson'], ['vesgueira']],
        beer_active: false,
      },
    }));
    const rStateRevealed = await waitForMsg(b.queue, (m) => m.type === 'remote_state' && m.state.shot_seq === 2, 'remote_state revealed');
    assert.deepStrictEqual(rStateRevealed.state.player_skills[0], ['__secret__']);
    assert.deepStrictEqual(rStateRevealed.state.active_curses[1], ['vesgueira'], 'guest must see real curse on own turn');
    assert.deepStrictEqual(rStateRevealed.state.active_curses[0], [], 'guest must not peek at host queued curse');
    console.log('[OK] Mira, tacada determinística, tapa, vaia, chat, privacidade/revelação de skills e snapshot testados!');

    // 9. Send a clean sync_report and a flagged desync sync_report, then verify /logs endpoints!
    b.ws.send(JSON.stringify({
      type: 'sync_report',
      report: { shot_seq: 1, max_delta: 0.0002, worst_ball: 3, pocket_diffs: [], turn_local: 0, turn_host: 0, fps_hint: 60 },
    }));
    await new Promise((r) => setTimeout(r, 150));
    b.ws.send(JSON.stringify({
      type: 'sync_report',
      report: {
        shot_seq: 2, max_delta: 0.042, worst_ball: 10,
        pocket_diffs: [{ id: 10, local: false, host: true }],
        turn_local: 0, turn_host: 1, turn_mismatch: true,
        curses_local: [], curses_host: ['vesgueira'], curse_mismatch: false,
        skill_counts_local: [1, 1], skill_counts_host: [1, 1], skill_count_mismatch: false,
        beer_mismatch: false, local_was_rolling: true, fps_hint: 45,
      },
    }));
    await new Promise((r) => setTimeout(r, 200));

    const logsJsonRes = await fetch(`${httpUrl}/logs?format=json`);
    assert.strictEqual(logsJsonRes.status, 200, '/logs?format=json must return 200');
    const logsJson = await logsJsonRes.json();
    assert.ok(logsJson.total >= 1, 'should have at least 1 logged match');
    const matchSummary = logsJson.matches.find((m) => m.room_code === code);
    assert.ok(matchSummary, 'match summary for test room must exist');
    assert.strictEqual(matchSummary.desync_count, 1, 'should count exactly 1 desync report');
    assert.strictEqual(matchSummary.pocket_diff_count, 1, 'should count 1 pocket diff');
    assert.strictEqual(matchSummary.max_ball_delta, 0.042, 'max_ball_delta should match');

    const desyncRes = await fetch(`${httpUrl}/logs/desyncs`);
    assert.strictEqual(desyncRes.status, 200, '/logs/desyncs must return 200');
    const desyncJson = await desyncRes.json();
    assert.ok(desyncJson.matches.some((m) => m.id === matchSummary.id), 'desyncs endpoint must include flagged match');

    const detailRes = await fetch(`${httpUrl}/logs/${encodeURIComponent(matchSummary.id)}`);
    assert.strictEqual(detailRes.status, 200, '/logs/:id must return 200');
    const detail = await detailRes.json();
    assert.ok(Array.isArray(detail.events) && detail.events.length >= 6, 'detail must include event timeline');
    assert.ok(detail.events.some((e) => e.kind === 'skill_use' && e.skill_id === 'vesgueira'), 'server log records cast skill_id for debugging');
    assert.ok(detail.events.some((e) => e.kind === 'sync_report' && e.is_desync === true), 'detail includes flagged sync_report');

    const htmlRes = await fetch(`${httpUrl}/logs`);
    assert.strictEqual(htmlRes.status, 200, '/logs HTML must return 200');
    const html = await htmlRes.text();
    assert.ok(html.includes(code), '/logs HTML should render the room code');
    console.log(`[OK] Logs da partida (${matchSummary.id}) e endpoints /logs, /logs/desyncs, /logs/:id validados!`);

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
