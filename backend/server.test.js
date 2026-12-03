const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const http = require('node:http');
const { E, replay, forfeitedAreas } = require('./matches');
const { openRecords, eloDelta } = require('./records');
const { createAuth } = require('./auth');
const { createRoomClock } = require('./room-clock');

test('room clock spends 30 seconds before charging only the active player’s bank', () => {
  let time = 0;
  const clock = createRoomClock(() => time);
  const full = { stepMs: 30000, bankMs: 180000 };
  assert.deepEqual(clock.snapshot(), { activeSeat: null, players: [full, full] });
  clock.start(0);
  time = 10000;
  assert.deepEqual(clock.snapshot(), { activeSeat: 0, players: [{ stepMs: 20000, bankMs: 180000 }, full] });
  time = 30000;
  assert.deepEqual(clock.snapshot().players[0], { stepMs: 0, bankMs: 180000 });
  time = 40000;
  clock.pause();
  time = 70000;
  assert.deepEqual(clock.snapshot(), { activeSeat: null, players: [{ stepMs: 0, bankMs: 170000 }, full] });
  clock.start(0);
  time = 75000;
  assert.deepEqual(clock.snapshot().players[0], { stepMs: 0, bankMs: 165000 });
  clock.start(1, { newTurn: true });
  time = 115000;
  assert.deepEqual(clock.snapshot(), { activeSeat: 1, players: [{ stepMs: 30000, bankMs: 165000 }, { stepMs: 0, bankMs: 170000 }] });
  clock.start(0, { newTurn: true });
  time += 194999;
  assert.equal(clock.remaining(), 1);
  time++;
  assert.equal(clock.remaining(), 0);
  clock.pause();
  assert.deepEqual(clock.snapshot(), { activeSeat: null, players: [{ stepMs: 0, bankMs: 0 }, { stepMs: 30000, bankMs: 170000 }] });
});

function inbox(ws) {
  const queue = [], waiters = [];
  ws.on('message', raw => {
    const msg = JSON.parse(raw);
    const waiter = waiters.shift();
    if (waiter) waiter(msg); else queue.push(msg);
  });
  return async type => {
    for (;;) {
      const msg = queue.shift() || await new Promise(resolve => waiters.push(resolve));
      if (msg.type === type) return msg;
    }
  };
}

test('same-origin guest clients create, join and sync a room', { timeout: 10000 }, async t => {
  const origin = 'http://localhost:8090';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, SIEGE_DB_FILE: ':memory:', HOST: '127.0.0.1', PORT: '0', PUBLIC_ORIGIN: origin, XUANTIAN_CLIENT_SECRET: '' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  });
  t.after(() => child.kill());
  const { type, port } = await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`Siege exited before listening: ${signal || code}`)));
  });
  assert.equal(type, 'listening');
  assert.ok(Number.isInteger(port) && port > 0);
  assert.equal(await (await fetch('http://127.0.0.1:' + port + '/healthz')).text(), 'ok');
  const wsURL = 'ws://127.0.0.1:' + port + '/ws';
  const a = new WebSocket(wsURL, { origin }), b = new WebSocket(wsURL, { origin });
  t.after(() => { a.terminate(); b.terminate(); });
  await Promise.all([once(a, 'open'), once(b, 'open')]);
  const pa = inbox(a), pb = inbox(b);
  const post = (ws, data) => ws.send(JSON.stringify(data));
  post(a, { type: 'create' });
  const { roomCode } = await pa('created');
  assert.match(roomCode, /^[A-Z0-9]{5}$/);
  const { matchId, clock: beforeJoin } = await pa('sync');
  assert.equal(beforeJoin.activeSeat, null);
  post(b, { type: 'join', roomCode });
  await pb('joined');
  await pa('opponent_joined');
  const [hostJoined, joined] = await Promise.all([pa('sync'), pb('sync')]);
  const full = { activeSeat: null, players: Array.from({ length: 2 }, () => ({ stepMs: 30000, bankMs: 180000 })) };
  assert.deepEqual(joined.clock, full);
  assert.deepEqual(hostJoined, joined);
  assert.deepEqual(joined.seats.map(p => p.rating), [null, null]);
  post(a, { type: 'swap', matchId, ply: 0 });
  const swapped = await pb('sync');
  assert.equal(swapped.state.hostBlue, true);
  assert.deepEqual(swapped.clock, full);
  assert.deepEqual(await pa('sync'), swapped);
  post(a, { type: 'play', matchId, ply: 0, action: 168 }); // wrong turn
  post(b, { type: 'sync', matchId, ply: 0, state: { turnCount: 900, gameOver: true } });
  post(b, { type: 'play', matchId, ply: 0, action: -1 });
  const rejected = await pb('sync');
  assert.equal(rejected.state.gameOver, false);
  assert.deepEqual(rejected.clock, full);
  await pb('error');
  const st = E.newGame();
  let end;
  for (let ply = 0; !end; ply++) {
    const side = st.currentPlayer;
    const action = E.legalActions(st, side)[0];
    assert.ok(Number.isInteger(action));
    post(side === 0 ? b : a, { type: 'play', matchId, ply, action });
    E.applyAction(st, side, action);
    end = E.terminalInfo(st);
    const [host, guest] = await Promise.all([pa('sync'), pb('sync')]);
    assert.deepEqual(host, guest);
    assert.equal(host.ply, ply + 1);
    assert.equal(host.state.winner, end?.winner ?? null);
    assert.equal(host.clock.activeSeat, end ? null : 1 - st.currentPlayer);
    assert.ok(host.clock.players.every(p => p.bankMs === 180000));
  }
  const response = await fetch('http://127.0.0.1:' + port + '/auth/records');
  assert.equal(response.status, 401);
});

test('SSO exchanges a browser-bound code once, refreshes serially and revokes on logout', async () => {
  const origin = 'https://siege.example.test', authOrigin = 'https://www.example.test';
  let challenge, refreshes = 0, revoked = false, calls = 0;
  const tokens = { access_token: 'access', refresh_token: 'refresh', refresh_expires_in: 300 };
  const auth = createAuth({ origin, authOrigin, clientId: 'siege', secret: 'mock', callback: origin + '/auth/callback' }, async (url, opts) => {
    switch (url.pathname) {
      case '/api/sso/token': {
        calls++;
        const body = JSON.parse(opts.body);
        assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
        assert.equal(body.redirect_uri, origin + '/auth/callback');
        return Response.json(tokens);
      }
      case '/api/sso/user':
        if (opts.headers.Authorization === 'Bearer access' && calls > 1) return new Response(null, { status: 401 });
        return Response.json({ user: { id: 'UUID', username: 'test' }, client_id: 'siege' });
      case '/api/sso/refresh':
        refreshes++;
        return Response.json({ ...tokens, access_token: 'new-access' });
      case '/api/sso/revoke':
        revoked = true;
        return Response.json({ ok: true });
    }
  });
  async function handle(path, cookie, method = 'GET', from = origin) {
    const headers = {};
    const res = {
      setHeader: (k, v) => { headers[k] = v; },
      writeHead: (s, h) => { res.status = s; Object.assign(headers, h); },
      end: body => { res.body = body && JSON.parse(body); }
    };
    await auth.handle({ method, headers: { cookie, origin: from } }, res, new URL(path, origin));
    return { ...res, headers };
  }
  const login = await handle('/auth/login');
  const redirect = new URL(login.headers.Location);
  challenge = redirect.searchParams.get('code_challenge');
  const ck = login.headers['Set-Cookie'].split(';')[0];
  const callback = '/auth/callback?code=one&state=' + redirect.searchParams.get('state');
  assert.equal((await handle(callback)).status, 400);
  const done = await handle(callback, ck);
  assert.equal(done.status, 303);
  assert.equal((await handle(callback, ck)).status, 400);
  assert.equal(calls, 1);
  calls++;
  const session = done.headers['Set-Cookie'][1].split(';')[0];
  const results = await Promise.all([handle('/auth/me', session), handle('/auth/me', session)]);
  assert.equal(results[0].body.user.id, 'UUID');
  assert.equal(results[1].body.user.id, 'UUID');
  assert.equal(refreshes, 1);
  assert.equal((await handle('/auth/logout', session, 'POST', authOrigin)).status, 403);
  assert.equal((await handle('/auth/logout', session, 'POST')).status, 200);
  assert.equal(revoked, true);
  assert.equal((await handle('/auth/me', session)).body.user, null);
});

test('registration starts a browser-bound authorization flow at the main site', async () => {
  const origin = 'https://siege.example.test', authOrigin = 'https://www.example.test';
  const callback = origin + '/auth/callback';
  const auth = createAuth({ origin, authOrigin, clientId: 'siege', secret: 'mock', callback });
  const headers = {};
  await auth.handle({ method: 'GET', headers: {} }, {
    setHeader: (k, v) => { headers[k] = v; },
    writeHead: (s, h) => { assert.equal(s, 303); Object.assign(headers, h); },
    end() {}
  }, new URL('/auth/register', origin));
  const registration = new URL(headers.Location);
  assert.equal(registration.origin + registration.pathname, authOrigin + '/register');
  const continuation = new URL(registration.searchParams.get('continue'), authOrigin);
  assert.equal(continuation.pathname, '/authorize');
  assert.equal(continuation.searchParams.get('redirect_uri'), callback);
  assert.equal(continuation.searchParams.get('code_challenge_method'), 'S256');
  assert.match(continuation.searchParams.get('code_challenge'), /^[\w-]{43}$/);
  assert.ok(headers['Set-Cookie'].startsWith('__Host-siege-login-' + continuation.searchParams.get('state') + '=1;'));
});


function sampleMatch() {
  const st = E.newGame(), actions = [];
  let end;
  while (!end) {
    const action = E.legalActions(st, st.currentPlayer)[0];
    actions.push(action);
    E.applyAction(st, st.currentPlayer, action);
    end = E.terminalInfo(st);
  }
  return { actions, end };
}

test('account summaries keep 20 displayed results and three replays per mode; outbox retries', async t => {
  const { actions, end } = sampleMatch();
  assert.deepEqual(replay(actions), end);
  assert.equal(replay(actions.slice(0, -1)), null);
  assert.equal(replay([...actions, 0]), null);
  let now = 100000, fail = true;
  const sent = [];
  const records = openRecords(':memory:', async payload => {
    if (fail) throw new Error('offline');
    sent.push(payload);
    return 201;
  }, () => now);
  t.after(() => records.close());
  const base = { mode: 'pve', difficulty: 'expert', actions, end,
    players: [{ userId: 'player', side: 0 }, { side: 1 }], verification: 'legal-replay' };
  for (let i = 0; i < 22; i++) {
    now++;
    assert.equal(records.save({ ...base, id: 'ai:' + i }), true);
    now++;
    assert.equal(records.save({ ...base, id: 'tx:' + i, difficulty: 'tongxuan' }), true);
  }
  assert.equal(records.save({ ...base, id: 'ai:1' }), false);
  assert.equal(records.save({ ...base, id: 'guest', players: [{ side: 1 }] }), false);
  assert.equal(records.save({ ...base, id: 'online', mode: 'p2p', verification: 'server' }), true);
  assert.equal(records.save({ ...base, id: 'local', mode: 'pvp' }), false);
  const profile = records.profile('player');
  for (const difficulty of ['expert', 'tongxuan']) {
    const bucket = profile['pve_' + difficulty];
    assert.equal(Object.values(bucket.totals).reduce((a, b) => a + b), 22);
    assert.equal(bucket.recent.length, 20);
    assert.equal(bucket.recent.filter(x => x.blob).length, 3);
    assert.ok(bucket.recent.every(x => x.mode === 'pve' && x.difficulty === difficulty));
    assert.ok(bucket.recent.every(x => x.ratingDelta === 0 && x.selfArea === end.s0 && x.opponentArea === end.s1));
  }
  assert.equal(profile.p2p.recent.length, 1);
  assert.equal(records.profile('other').pve_expert.recent.length, 0);
  await records.flush();
  assert.equal(sent.length, 0);
  fail = false;
  now += 10001;
  for (let i = 0; i < 6; i++) await records.flush();
  assert.equal(sent.length, 45);
  assert.equal(new Set(sent.map(x => x.matchId)).size, 45);
  assert.ok(sent.every(x => x.players.length === 1 && x.players[0].ratingDelta === 0));
  assert.ok(sent.every(x => x.players[0].details.selfArea === end.s0 && x.players[0].details.opponentArea === end.s1));
});

test('online results use each account’s perspective in history and on the main site', async t => {
  const sent = [];
  const records = openRecords(':memory:', async payload => { sent.push(payload); return 201; });
  t.after(() => records.close());
  const { actions, end } = sampleMatch();
  assert.notEqual(end.s0, end.s1);
  records.save({ id: 'room', mode: 'p2p', actions, end, verification: 'server',
    players: [{ userId: 'blue', side: 1 }, { userId: 'red', side: 0 }] });
  await records.flush();
  for (const [userId, side, selfArea, opponentArea] of [['blue', 1, end.s1, end.s0], ['red', 0, end.s0, end.s1]]) {
    const [row] = records.profile(userId).p2p.recent;
    const result = sent[0].players.find(p => p.userId === userId);
    const outcome = end.winner === side ? 'win' : 'loss';
    assert.deepEqual([row.selfArea, row.opponentArea, row.ratingDelta, row.outcome], [selfArea, opponentArea, 0, outcome]);
    assert.deepEqual([result.details.selfArea, result.details.opponentArea, result.ratingDelta, result.outcome],
      [selfArea, opponentArea, 0, outcome]);
  }
});

test('existing database recovers areas only from retained replays and reopens cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siege-records-'));
  const file = join(dir, 'matches.sqlite');
  const { actions, end } = sampleMatch();
  const outcome = end.winner === 'draw' ? 'draw' : end.winner === 1 ? 'win' : 'loss';
  try {
    const old = new DatabaseSync(file);
    try {
      old.exec(`CREATE TABLE finished (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL, difficulty TEXT, ts INTEGER NOT NULL,
        winner TEXT NOT NULL, plies INTEGER NOT NULL
      );
      CREATE TABLE history (
        user_id TEXT NOT NULL, match_id TEXT NOT NULL REFERENCES finished(id), mode TEXT NOT NULL,
        ts INTEGER NOT NULL, side INTEGER NOT NULL, outcome TEXT NOT NULL, actions TEXT,
        PRIMARY KEY (user_id, match_id)
      );`);
      for (const [id, ts, saved] of [['retained', 2, JSON.stringify(actions)], ['pruned', 1, null]]) {
        old.prepare('INSERT INTO finished VALUES (?, ?, ?, ?, ?, ?)').run(id, 'pve', 'expert', ts, String(end.winner), actions.length);
        old.prepare('INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?)').run('player', id, 'pve', ts, 1, outcome, saved);
      }
    } finally { old.close(); }
    for (let i = 0; i < 2; i++) {
      const current = openRecords(file);
      try {
        const [retained, pruned] = current.profile('player').pve_expert.recent;
        assert.deepEqual([retained.selfArea, retained.opponentArea, retained.ratingDelta], [end.s1, end.s0, 0]);
        assert.deepEqual([pruned.selfArea, pruned.opponentArea, pruned.ratingDelta], [null, null, 0]);
      } finally { current.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('forfeit awards one cell to the loser and excludes sealed-off cells from the winner', () => {
  const state = E.newGame();
  assert.deepEqual(forfeitedAreas(state, 1), { s0: 1, s1: 48 });
  for (let col = 0; col < 3; col++) E.placeWall(state, 0, col, E.WALL_DIRS.indexOf('bottom'));
  E.placeWall(state, 0, 2, E.WALL_DIRS.indexOf('right'));
  assert.deepEqual(E.computeRegions(state), [46, 46, false]);
  assert.deepEqual(forfeitedAreas(state, 1), { s0: 1, s1: 45 });
  assert.deepEqual(forfeitedAreas(state, 0), { s0: 45, s1: 1 });
});

test('area-weighted Elo rewards larger wins without changing draw or zero-floor rules', () => {
  for (const [areaDiff, delta] of [[2, 17], [20, 22], [44, 30], [47, 31]]) {
    assert.equal(eloDelta(1200, 1200, 1, areaDiff), delta);
    assert.equal(eloDelta(1200, 1200, 0, areaDiff), -delta);
  }
  assert.equal(eloDelta(1000, 1200, 0.5, 47), eloDelta(1000, 1200, 0.5));
  assert.equal(eloDelta(5, 0, 0, 47), -5);
  assert.equal(eloDelta(0, 5, 1, 47), 5);
});

test('opening an existing ladder leaves saved ratings intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siege-elo-'));
  const file = join(dir, 'matches.sqlite');
  try {
    const old = new DatabaseSync(file);
    try {
      old.exec(`CREATE TABLE ladder (user_id TEXT PRIMARY KEY, username TEXT NOT NULL, rating INTEGER NOT NULL);
        INSERT INTO ladder VALUES ('red', 'Red', 1216), ('blue', 'Blue', 1184);`);
    } finally { old.close(); }
    const records = openRecords(file);
    try {
      assert.equal(records.rating('red'), 1216);
      assert.equal(records.rating('blue'), 1184);
    } finally { records.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('authenticated queue, reconnect and resignation settle a single ranked match', { timeout: 15000 }, async t => {
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const data = parts.length ? JSON.parse(Buffer.concat(parts)) : {};
    let response, status = 200;
    if (req.url === '/api/sso/token') response = { access_token: data.code, refresh_token: 'refresh', refresh_expires_in: 300 };
    else if (req.url === '/api/sso/user') {
      const username = req.headers.authorization.split(' ')[1];
      response = { client_id: 'siege', user: { id: 'id-' + username, username } };
    } else if (req.url === '/api/game/siege/matches') { response = { ok: true }; status = 201; }
    else { response = {}; status = 404; }
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
  });
  upstream.listen(0, '127.0.0.1');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  await once(upstream, 'listening');
  const origin = 'http://localhost:8090';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', PUBLIC_ORIGIN: origin, SIEGE_DB_FILE: ':memory:',
      XUANTIAN_AUTH_ORIGIN: 'http://127.0.0.1:' + upstream.address().port, XUANTIAN_CLIENT_ID: 'siege', XUANTIAN_CLIENT_SECRET: 'mock' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  });
  t.after(() => child.kill());
  const [{ port }] = await once(child, 'message');
  const base = 'http://127.0.0.1:' + port;
  async function login(name) {
    const request = await fetch(base + '/auth/login', { redirect: 'manual' });
    const state = new URL(request.headers.get('location')).searchParams.get('state');
    const result = await fetch(base + '/auth/callback?state=' + state + '&code=' + name, {
      redirect: 'manual', headers: { Cookie: request.headers.get('set-cookie').split(';')[0] }
    });
    assert.equal(result.status, 303);
    return result.headers.getSetCookie()[1].split(';')[0];
  }
  async function dial(cookie) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { origin, headers: { Cookie: cookie } });
    t.after(() => ws.terminate());
    const next = inbox(ws);
    await once(ws, 'open');
    return { ws, next, send: data => ws.send(JSON.stringify(data)) };
  }
  const cookieA = await login('Jade'), cookieB = await login('Pine');
  const a = await dial(cookieA), b = await dial(cookieB), duplicate = await dial(cookieA);
  const guest = await dial('');
  guest.send({ type: 'quick_match' });
  await guest.next('error');
  a.send({ type: 'quick_match' });
  assert.equal((await a.next('queue')).waiting, true);
  duplicate.send({ type: 'quick_match' });
  await duplicate.next('error');
  a.send({ type: 'cancel_match' });
  assert.equal((await a.next('queue')).waiting, false);
  a.send({ type: 'quick_match' });
  await a.next('queue');
  b.send({ type: 'quick_match' });
  const [aa, bb] = await Promise.all([a.next('matched'), b.next('matched')]);
  assert.equal(aa.roomCode, bb.roomCode);
  assert.equal(aa.opponentName, 'Pine');
  assert.equal(bb.opponentName, 'Jade');
  assert.equal(aa.ranked, true);
  const init = await a.next('sync');
  await b.next('sync');
  assert.deepEqual(init.seats, [{ username: 'Jade', rating: 1200 }, { username: 'Pine', rating: 1200 }]);
  assert.equal(init.clock.activeSeat, null);
  assert.ok(init.clock.players.every(p => p.stepMs === 30000 && p.bankMs === 180000));
  a.send({ type: 'reset' });
  await a.next('error');
  a.send({ type: 'sync_request' });
  assert.equal((await a.next('sync')).matchId, init.matchId);
  const first = E.newGame();
  const starter = init.state.hostBlue ? b : a;
  starter.send({ type: 'play', matchId: init.matchId, ply: 0, action: E.legalActions(first, 0)[0] });
  const afterFirst = await a.next('sync');
  assert.equal(afterFirst.ply, 1);
  assert.equal(afterFirst.clock.activeSeat, 1 - Number(init.state.hostBlue));
  assert.equal(afterFirst.clock.players[Number(init.state.hostBlue)].stepMs, 30000);
  assert.equal((await b.next('sync')).ply, 1);
  b.ws.terminate();
  await a.next('opponent_disconnected');
  const paused = await a.next('sync');
  assert.equal(paused.ready, false);
  assert.equal(paused.clock.activeSeat, null);
  const back = await dial(cookieB);
  back.send({ type: 'resume', roomCode: bb.roomCode });
  await back.next('resumed');
  assert.equal((await back.next('sync')).matchId, init.matchId);
  const resumed = await a.next('sync');
  assert.equal(resumed.ready, true);
  assert.equal(resumed.clock.activeSeat, afterFirst.clock.activeSeat);
  assert.ok(resumed.clock.players[resumed.clock.activeSeat].stepMs <= paused.clock.players[resumed.clock.activeSeat].stepMs);
  back.send({ type: 'leave' });
  const done = await a.next('sync');
  assert.equal(done.finishReason, 'resign');
  assert.equal(done.clock.activeSeat, null);
  assert.deepEqual(done.seats.map(p => p.rating), [1231, 1169]);
  assert.equal(done.state.players[done.state.winner].regionSize, 48);
  assert.equal(done.state.players[1 - done.state.winner].regionSize, 1);
  assert.deepEqual(Object.values(done.ratingChanges).sort((a, b) => a - b), [-31, 31]);
  await a.next('room_closed');
  const profile = await (await fetch(base + '/auth/records', { headers: { Cookie: cookieA } })).json();
  assert.equal(profile.rating, 1231);
  assert.equal(profile.averageAreaDiff, 47);
  assert.equal(profile.modes.p2p.recent[0].ratingDelta, 31);
  assert.equal(profile.modes.p2p.recent[0].selfArea, 48);
  assert.equal(profile.modes.p2p.recent[0].opponentArea, 1);
  assert.equal(profile.modes.p2p.recent[0].blob.n, 2);
  const lost = await (await fetch(base + '/auth/records', { headers: { Cookie: cookieB } })).json();
  assert.equal(lost.averageAreaDiff, -47);
  assert.equal(lost.modes.p2p.recent[0].selfArea, 1);
  assert.equal(lost.modes.p2p.recent[0].opponentArea, 48);
  assert.deepEqual(lost.modes.p2p.recent[0].blob, profile.modes.p2p.recent[0].blob);
  const { players } = await (await fetch(base + '/auth/leaderboard')).json();
  assert.deepEqual(players.map(p => [p.username, p.rating, p.games, p.wins]), [['Jade', 1231, 1, 1], ['Pine', 1169, 1, 0]]);
  assert.ok(players.every(p => !('userId' in p)));

  a.send({ type: 'quick_match' });
  await a.next('queue');
  back.send({ type: 'quick_match' });
  const [, nextRoom] = await Promise.all([a.next('matched'), back.next('matched')]);
  await Promise.all([a.next('sync'), back.next('sync')]);
  back.ws.terminate();
  await a.next('opponent_disconnected');
  assert.equal((await a.next('sync')).ready, false);
  const reconnected = await dial(cookieB);
  reconnected.send({ type: 'resume', roomCode: nextRoom.roomCode });
  await reconnected.next('resumed');
  assert.equal((await a.next('sync')).ready, true);
  reconnected.ws.terminate();
  const disconnected = await a.next('sync');
  assert.equal(disconnected.finishReason, 'disconnect');
  assert.equal(disconnected.state.players[disconnected.state.winner].regionSize, 48);
  assert.equal(disconnected.state.players[1 - disconnected.state.winner].regionSize, 1);
  const delta = eloDelta(1231, 1169, 1, 47);
  assert.deepEqual(Object.values(disconnected.ratingChanges).sort((x, y) => x - y), [-delta, delta]);
  const final = await (await fetch(base + '/auth/records', { headers: { Cookie: cookieA } })).json();
  assert.equal(final.rating, 1231 + delta);
  assert.equal(final.modes.p2p.recent[0].selfArea, 48);
  assert.equal(final.modes.p2p.recent[1].ratingDelta, 31);
});

test('stored online replays may outlive the twenty-row recent list', () => {
  let time = 0;
  const records = openRecords(':memory:', null, () => ++time);
  try {
    const { actions, end } = sampleMatch();
    const entry = { mode: 'p2p', verification: 'server', players: [{ userId: 'player', side: 0 }], end, actions };
    for (let i = 1; i <= 4; i++) records.save({ ...entry, id: 'played-' + i });
    for (let i = 1; i <= 20; i++) {
      records.save({ ...entry, id: 'no-moves-' + i, end: { winner: 1 }, actions: [], finishReason: 'resign' });
    }
    const { recent, olderReplays } = records.profile('player').p2p;
    assert.equal(recent.length, 20);
    assert.ok(recent.every(row => !row.blob));
    assert.deepEqual(olderReplays.map(row => row.id), ['played-4', 'played-3', 'played-2']);
    assert.ok(olderReplays.every(row => row.blob.n === actions.length + 1));
  } finally { records.close(); }
});

test('top 100 and area averages use all results, not just the recent list', () => {
  const records = openRecords(':memory:');
  try {
    const { actions, end } = sampleMatch();
    const base = { mode: 'p2p', actions, end, ranked: true, verification: 'server' };
    const player = { userId: 'player', username: 'Player', side: end.winner };
    const opponent = { userId: 'opponent', username: 'Opponent', side: 1 - end.winner };
    for (let i = 0; i < 21; i++) records.save({ ...base, id: 'rated-' + i, players: [player, opponent] });
    records.save({ ...base, id: 'last', actions: [], end: { winner: opponent.side }, finishReason: 'timeout', players: [player, opponent] });
    assert.equal(records.save({ ...base, id: 'last', players: [player, opponent] }), false);
    for (let i = 0; i < 55; i++) {
      records.save({ ...base, id: 'other-' + i, players: [
        { userId: 'winner-' + i, username: 'Winner ' + i, side: end.winner },
        { userId: 'loser-' + i, username: 'Loser ' + i, side: 1 - end.winner }] });
    }
    const top = records.leaderboard();
    assert.equal(top.length, 100);
    assert.ok(top.every((row, i) => row.rank === i + 1 && (!i || top[i - 1].rating >= row.rating)));
    assert.equal(top[0].games, 22);
    assert.equal(top[0].wins, 21);
    assert.equal(top[0].winRate, 21 / 22);
    assert.equal(top[0].areaGames, 21);
    assert.equal(top[0].averageAreaDiff, Math.abs(end.s0 - end.s1));
    assert.equal(records.areaSummary('player').areaGames, 21);
    const profile = records.profile('player');
    assert.equal(profile.p2p.recent.length, 20);
    assert.equal(profile.p2p.recent.filter(x => x.blob).length, 3);
  } finally { records.close(); }
});
