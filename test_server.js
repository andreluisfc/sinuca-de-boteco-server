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
    const profA0 = await waitForMsg(a.queue, (m) => m.type === 'profile_state', 'profile_state A');
    const profB0 = await waitForMsg(b.queue, (m) => m.type === 'profile_state', 'profile_state B');
    assert.strictEqual(profA0.profile.chips, 100, 'new player starts with 100 chips');
    assert.ok(profA0.token && profA0.token.startsWith('sp1.'), 'server issues signed sp1 token');
    console.log('[OK] Dois jogadores conectados via WebSocket com perfis assinados');

    // 2b. Verify tamper rejection, anti-replay, shop, daily bonus & bot match nonce!
    const parts = profA0.token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')), chips: 99999 })).toString('base64url');
    const forgedToken = `${parts[0]}.${forgedPayload}.${parts[2]}`;
    const cTamper = await connectClient(wsUrl);
    await waitForMsg(cTamper.queue, (m) => m.type === 'welcome', 'welcome tamper');
    cTamper.ws.send(JSON.stringify({ type: 'hello', name: 'Espertinho', profile_token: forgedToken }));
    const tamperRes = await waitForMsg(cTamper.queue, (m) => m.type === 'profile_state', 'tamper profile_state');
    assert.strictEqual(tamperRes.tampered, true, 'forged token must be flagged tampered');
    assert.strictEqual(tamperRes.profile.chips, 100, 'forged token must reset chips to 100');
    cTamper.ws.close();

    // Daily bonus +25 (once!)
    a.ws.send(JSON.stringify({ type: 'claim_daily' }));
    const daily1 = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.daily_result, 'daily 1');
    assert.strictEqual(daily1.daily_result.ok, true);
    assert.strictEqual(daily1.profile.chips, 125);
    await new Promise((r) => setTimeout(r, 450));
    a.ws.send(JSON.stringify({ type: 'claim_daily' }));
    const daily2 = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.daily_result, 'daily 2');
    assert.strictEqual(daily2.daily_result.ok, false);
    assert.strictEqual(daily2.daily_result.reason, 'already_claimed');

    // Shop buy Madeira (50 chips -> 75 left), reject Neon (300 -> insufficient_chips), reject locked equip
    a.ws.send(JSON.stringify({ type: 'buy_item', category: 'cue', id: 'madeira' }));
    const buyOk = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.shop_result, 'buy madeira');
    assert.strictEqual(buyOk.shop_result.ok, true);
    assert.strictEqual(buyOk.profile.chips, 75);
    assert.strictEqual(buyOk.profile.cue, 'madeira');
    await new Promise((r) => setTimeout(r, 250));
    a.ws.send(JSON.stringify({ type: 'buy_item', category: 'cue', id: 'neon' }));
    const buyFail = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.shop_result, 'buy neon');
    assert.strictEqual(buyFail.shop_result.ok, false);
    assert.strictEqual(buyFail.shop_result.reason, 'insufficient_chips');
    a.ws.send(JSON.stringify({ type: 'set_loadout', felt: 'preto' }));
    const loadoutRes = await waitForMsg(a.queue, (m) => m.type === 'profile_state', 'locked loadout');
    assert.strictEqual(loadoutRes.profile.felt, 'verde', 'must not equip locked felt');

    // Replay check: old profA0 token has lower rev than current A profile!
    const cReplay = await connectClient(wsUrl);
    await waitForMsg(cReplay.queue, (m) => m.type === 'welcome', 'welcome replay');
    cReplay.ws.send(JSON.stringify({ type: 'hello', name: 'André', profile_token: profA0.token }));
    const replayRes = await waitForMsg(cReplay.queue, (m) => m.type === 'profile_state', 'replay profile_state');
    assert.strictEqual(replayRes.replayed, true, 'stale token must be rejected as replay');
    assert.strictEqual(replayRes.profile.chips, 100);
    cReplay.ws.close();

    // Bot match single-use nonce (+20 for Normal win -> 95 chips)
    a.ws.send(JSON.stringify({ type: 'start_bot_match', bot_level: 1, bet: 0 }));
    const bmAck = await waitForMsg(a.queue, (m) => m.type === 'bot_match_ack', 'bot_match_ack');
    assert.strictEqual(bmAck.ok, true);
    a.ws.send(JSON.stringify({ type: 'finish_bot_match', match_token: bmAck.match_token, won: true }));
    const bmWin = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.match_reward, 'bot win reward');
    assert.strictEqual(bmWin.match_reward.delta, 20);
    assert.strictEqual(bmWin.profile.chips, 95);
    a.ws.send(JSON.stringify({ type: 'finish_bot_match', match_token: bmAck.match_token, won: true }));
    const bmReuse = await waitForMsg(a.queue, (m) => m.type === 'bot_match_error', 'bot nonce reuse');
    assert.strictEqual(bmReuse.reason, 'invalid_match');
    console.log('[OK] Anti-adulteração HMAC, anti-replay, Loja, Bônus Diário e Nonce Bot validados!');

    // 2c. Test 4 new skills accepted & fantasma pos relay!
    void profB0;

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
    assert.ok(startA.starting_player === 0 || startA.starting_player === 1, 'starting_player must be 0 or 1');
    assert.strictEqual(startA.starting_player, startB.starting_player, 'both players must agree on starting_player');
    console.log(`[OK] Partida iniciada sincronizada (mesma semente, sai seat ${startA.starting_player})`);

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

    await new Promise((r) => setTimeout(r, 250));
    b.ws.send(JSON.stringify({ type: 'skill_use', slot: 0, skill_id: 'fantasma', beer_pos: [-0.22, 0.14] }));
    const rGhostSkill = await waitForMsg(a.queue, (m) => m.type === 'remote_skill' && m.seat === 1 && m.skill_id === 'fantasma', 'remote_skill fantasma');
    assert.deepStrictEqual(rGhostSkill.beer_pos, [-0.22, 0.14], 'fantasma pos must relay to host');
    for (const sk of ['olho_vidro', 'espelho', 'terremoto']) {
      await new Promise((r) => setTimeout(r, 220));
      b.ws.send(JSON.stringify({ type: 'skill_use', slot: 0, skill_id: sk }));
      const rNewSk = await waitForMsg(a.queue, (m) => m.type === 'remote_skill' && m.skill_id === sk, `remote_skill ${sk}`);
      assert.strictEqual(rNewSk.skill_id, sk);
    }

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

    // 9. Verify false-positive turn_mismatch with local_was_rolling: true is NOT flagged,
    // and real pocket_diff desync IS flagged!
    b.ws.send(JSON.stringify({
      type: 'sync_report',
      report: {
        shot_seq: 1, max_delta: 0.0012, worst_ball: 3, pocket_diffs: [],
        turn_local: 0, turn_host: 1, turn_mismatch: true,
        local_was_rolling: true, fps_hint: 48,
      },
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

    // 10. Settle PvP game_over and confirm server rewards Host (+15 free PvP) & updates series!
    a.ws.send(JSON.stringify({
      type: 'state_sync',
      state: {
        shot_seq: 3, current_player: 0, game_over: true, winner: 0,
        player_skills: [[], []], active_curses: [[], []], balls: [],
      },
    }));
    const rewardA = await waitForMsg(a.queue, (m) => m.type === 'profile_state' && m.match_reward && !m.match_reward.is_bot, 'pvp reward A');
    assert.strictEqual(rewardA.match_reward.delta, 15, 'free PvP win grants +15 chips');
    assert.deepStrictEqual(rewardA.match_reward.series, [1, 0], 'series must increment to [1, 0]');
    assert.ok(rewardA.profile.tag && /^[A-Z0-9]{4}$/.test(rewardA.profile.tag), 'profile must expose 4-char immutable tag');
    console.log('[OK] Pagamento PvP, tag imutável e série validados!');

    // 10b. Verify Ranking endpoint (/leaderboard + WS get_leaderboard)
    const lbHttp = await fetch(`${httpUrl}/leaderboard?limit=10`);
    assert.strictEqual(lbHttp.status, 200, '/leaderboard must return 200');
    const lbJson = await lbHttp.json();
    assert.strictEqual(lbJson.ok, true);
    assert.ok(Array.isArray(lbJson.rows), '/leaderboard rows must be array');
    a.ws.send(JSON.stringify({ type: 'get_leaderboard' }));
    const lbWs = await waitForMsg(a.queue, (m) => m.type === 'leaderboard_data', 'leaderboard_data');
    assert.strictEqual(lbWs.self_tag, rewardA.profile.tag, 'leaderboard_data must return matching self_tag');
    assert.ok(rewardA.profile.tier && rewardA.profile.tier.pt, 'profile must include tier patent');
    assert.strictEqual(typeof rewardA.profile.win_rate, 'number', 'profile must include win_rate');
    a.ws.send(JSON.stringify({ type: 'get_player_card', id: rewardA.profile.id }));
    const pcard = await waitForMsg(a.queue, (m) => m.type === 'player_card', 'player_card');
    assert.ok(pcard.card && pcard.card.tag === rewardA.profile.tag, 'player_card must return public card');
    console.log('[OK] Endpoint /leaderboard, patentes, player_card e WS get_leaderboard validados!');

    // 10c. Verify Matchmaking ("Fila Rápida") matches 2 real players into an auto-created PvP room!
    const q1 = await connectClient(wsUrl);
    const q2 = await connectClient(wsUrl);
    await waitForMsg(q1.queue, (m) => m.type === 'welcome', 'welcome q1');
    await waitForMsg(q2.queue, (m) => m.type === 'welcome', 'welcome q2');
    q1.ws.send(JSON.stringify({ type: 'hello', name: 'Fila1' }));
    q2.ws.send(JSON.stringify({ type: 'hello', name: 'Fila2' }));
    await waitForMsg(q1.queue, (m) => m.type === 'profile_state', 'prof q1');
    await waitForMsg(q2.queue, (m) => m.type === 'profile_state', 'prof q2');

    q1.ws.send(JSON.stringify({ type: 'queue_join', bet: 0, fast_mode: false }));
    const q1Wait = await waitForMsg(q1.queue, (m) => m.type === 'queue_status' && m.searching === true, 'q1 searching');
    assert.strictEqual(q1Wait.searching, true);

    q2.ws.send(JSON.stringify({ type: 'queue_join', bet: 0, fast_mode: false }));
    const q1Match = await waitForMsg(q1.queue, (m) => m.type === 'match_started', 'q1 match_started');
    const q2Match = await waitForMsg(q2.queue, (m) => m.type === 'match_started', 'q2 match_started');
    assert.strictEqual(q1Match.room.code, q2Match.room.code, 'matchmaking must place both players in same room');
    assert.strictEqual(q1Match.seed, q2Match.seed, 'matchmaking room must share same seed');
    q1.ws.close();
    q2.ws.close();
    console.log('[OK] Fila Rápida (matchmaking real) pareou 2 jogadores automaticamente!');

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

    // 12. Verify rematch alternates starting_player!
    a.ws.send(JSON.stringify({ type: 'rematch' }));
    const rematchA = await waitForMsg(a.queue, (m) => m.type === 'match_started', 'rematchA');
    assert.strictEqual(rematchA.starting_player, 1 - startA.starting_player, 'rematch must alternate starting_player');
    console.log(`[OK] Alternância de saída na revanche (${startA.starting_player}->${rematchA.starting_player}) validada!`);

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
