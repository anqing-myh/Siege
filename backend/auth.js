const { randomBytes, createHash } = require('node:crypto');

const token = () => randomBytes(32).toString('base64url');
const SESSION = '__Host-siege';
const PENDING = '__Host-siege-login';
const cookies = req => (req.headers.cookie || '').split(/;\s*/);
const get = (req, name) => cookies(req).find(c => c.startsWith(name + '='))?.slice(name.length + 1);
const cookie = (name, value, age) => name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age;

function createAuth({ origin, authOrigin, clientId, secret, callback }, request = fetch) {
  const enabled = !!secret, pending = new Map(), sessions = new Map();
  const basic = 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64');
  function add(map, key, value) {
    for (const [k, item] of map) if (item.until <= Date.now()) map.delete(k);
    if (map.size >= 2048) throw new Error('Session limit reached');
    map.set(key, value);
  }
  async function api(path, body, access) {
    return request(new URL(path, authOrigin), {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: access ? 'Bearer ' + access : basic, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(6000), redirect: 'error'
    });
  }
  async function identity(access) {
    const r = await api('/api/sso/user', null, access);
    if (r.status === 401) return null;
    if (!r.ok) throw new Error('Account service unavailable');
    const data = await r.json();
    if (data.client_id !== clientId || !data.user?.id || typeof data.user.username !== 'string') throw new Error('Invalid identity');
    return { id: data.user.id, username: data.user.username };
  }
  function update(s, data) {
    if (!data.access_token || !data.refresh_token || !(data.refresh_expires_in > 0)) throw new Error('Invalid tokens');
    s.access = data.access_token;
    s.refresh = data.refresh_token;
    s.until = Date.now() + data.refresh_expires_in * 1000;
  }
  async function verifiedUser(req) {
    const id = get(req, SESSION), s = sessions.get(id);
    if (!s || s.until <= Date.now()) { sessions.delete(id); return null; }
    s.check ||= (async () => {
      let who = await identity(s.access);
      if (!who) {
        const r = await api('/api/sso/refresh', { refresh_token: s.refresh });
        if (!r.ok) throw new Error('Refresh failed');
        update(s, await r.json());
        who = await identity(s.access);
      }
      if (!who) throw new Error('Session revoked');
      return who;
    })().catch(() => { sessions.delete(id); return null; }).finally(() => { s.check = null; });
    const who = await s.check;
    return sessions.get(id) === s ? who : null;
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/auth/')) return false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const redirect = location => { res.writeHead(303, { Location: location }); res.end(); };
    if (req.method === 'GET' && url.pathname === '/auth/me') {
      json(200, { enabled, user: await verifiedUser(req) });
    } else if (!enabled) {
      json(503, { error: '账号登录暂未配置，仍可游客游玩' });
    } else if (req.method === 'GET' && ['/auth/login', '/auth/register'].includes(url.pathname)) {
      const verifier = token(), state = token(), name = PENDING + '-' + state;
      add(pending, state, { verifier, until: Date.now() + 300000 });
      res.setHeader('Set-Cookie', cookie(name, '1', 300));
      const target = new URL('/authorize', authOrigin);
      target.search = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: callback, state,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
      });
      if (url.pathname === '/auth/register') {
        const registration = new URL('/register', authOrigin);
        registration.searchParams.set('continue', target.pathname + target.search);
        redirect(registration.href);
      } else {
        redirect(target.href);
      }
    } else if (req.method === 'GET' && url.pathname === '/auth/callback') {
      const state = url.searchParams.get('state'), code = url.searchParams.get('code');
      const attempt = pending.get(state), name = PENDING + '-' + state;
      if (!attempt || attempt.until <= Date.now() || !code || !cookies(req).includes(name + '=1')) {
        json(400, { error: '登录交接已失效，请从游戏重新登录' }); return true;
      }
      pending.delete(state);
      res.setHeader('Set-Cookie', cookie(name, '', 0));
      try {
        const r = await api('/api/sso/token', { code, code_verifier: attempt.verifier, redirect_uri: callback });
        if (!r.ok) throw new Error('Exchange failed');
        const s = {}, id = token();
        update(s, await r.json());
        if (!await identity(s.access)) throw new Error('Account unavailable');
        add(sessions, id, s);
        sessions.delete(get(req, SESSION));
        res.setHeader('Set-Cookie', [cookie(name, '', 0), cookie(SESSION, id, Math.floor((s.until - Date.now()) / 1000))]);
        redirect('/');
      } catch {
        json(502, { error: '账号交接失败，请从游戏重试' });
      }
    } else if (req.method === 'POST' && url.pathname === '/auth/logout') {
      if (req.headers.origin !== origin) { json(403, { error: '来源不匹配' }); return true; }
      const id = get(req, SESSION), s = sessions.get(id);
      sessions.delete(id);
      res.setHeader('Set-Cookie', cookie(SESSION, '', 0));
      if (s) {
        await s.check;
        await api('/api/sso/revoke', { refresh_token: s.refresh }).catch(() => {});
      }
      json(200, { ok: true });
    } else {
      json(404, { error: '未找到接口' });
    }
    return true;
  }
  return { handle, verifiedUser };
}
module.exports = { createAuth };
