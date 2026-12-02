const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createHash } = require('node:crypto');
const { createAuth } = require('./auth');

test('same-origin guest clients create, join and sync a room', { timeout: 10000 }, async t => {
  const origin = 'http://localhost:8090';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', PUBLIC_ORIGIN: origin, XUANTIAN_CLIENT_SECRET: '' },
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
  const receive = async ws => JSON.parse((await once(ws, 'message'))[0]);
  const made = receive(a);
  a.send(JSON.stringify({ type: 'create' }));
  const { roomCode } = await made;
  assert.match(roomCode, /^[A-Z0-9]{5}$/);
  const welcoming = receive(a), joined = receive(b);
  b.send(JSON.stringify({ type: 'join', roomCode }));
  assert.equal((await joined).type, 'joined');
  assert.equal((await welcoming).type, 'opponent_joined');
  const synced = receive(b);
  a.send(JSON.stringify({ type: 'sync', state: { turnCount: 1 } }));
  assert.deepEqual((await synced).state, { turnCount: 1 });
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
