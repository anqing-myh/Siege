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
const { E, replay } = require('./matches');
const { openRecords } = require('./records');
const { createAuth } = require('./auth');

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
  function messages(ws) {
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
  const pa = messages(a), pb = messages(b);
  const post = (ws, data) => ws.send(JSON.stringify(data));
  post(a, { type: 'create' });
  const { roomCode } = await pa('created');
  assert.match(roomCode, /^[A-Z0-9]{5}$/);
  const { matchId } = await pa('sync');
  post(b, { type: 'join', roomCode });
  await pb('joined');
  await pa('opponent_joined');
  await pb('sync');
  post(b, { type: 'play', matchId, ply: 0, action: 168 }); // wrong turn
  post(a, { type: 'sync', matchId, ply: 0, state: { turnCount: 900, gameOver: true } });
  post(a, { type: 'play', matchId, ply: 0, action: -1 });
  assert.equal((await pa('sync')).state.gameOver, false);
  await pa('error');
  const st = E.newGame();
  let end;
  for (let ply = 0; !end; ply++) {
    const side = st.currentPlayer;
    const action = E.legalActions(st, side)[0];
    assert.ok(Number.isInteger(action));
    post(side === 0 ? a : b, { type: 'play', matchId, ply, action });
    E.applyAction(st, side, action);
    end = E.terminalInfo(st);
    const [host, guest] = await Promise.all([pa('sync'), pb('sync')]);
    assert.deepEqual(host, guest);
    assert.equal(host.ply, ply + 1);
    assert.equal(host.state.winner, end?.winner ?? null);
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
