const { WebSocketServer } = require('ws');
const http = require('http');

const { randomInt, randomUUID } = require('node:crypto');
const { createAuth } = require('./auth');
const PORT = Number(process.env.PORT ?? 3400);
const HOST = process.env.HOST || '127.0.0.1';
const origin = new URL(process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:' + PORT).origin;
const { E, replay, forfeitedAreas, view, readPreview } = require('./matches');
const { openRecords, INITIAL_RATING } = require('./records');
const { performance } = require('node:perf_hooks');
const { createRoomClock } = require('./room-clock');
const clientId = process.env.XUANTIAN_CLIENT_ID || 'siege';
const authOrigin = process.env.XUANTIAN_AUTH_ORIGIN || 'https://www.xuantiangame.com';
const secret = process.env.XUANTIAN_CLIENT_SECRET;
const auth = createAuth({ origin, authOrigin, clientId, secret,
  callback: process.env.XUANTIAN_REDIRECT_URI || origin + '/auth/callback' });
const records = openRecords(process.env.SIEGE_DB_FILE ||
  (process.env.NODE_ENV === 'production' ? '/var/lib/siege/matches.sqlite' : ':memory:'),
secret && (async payload => {
  const response = await fetch(new URL('/api/game/' + encodeURIComponent(clientId) + '/matches', authOrigin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { 'Content-Type': 'application/json',
      Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64') },
    body: JSON.stringify(payload)
  });
  await response.body?.cancel();
  return response.status;
}));
const flushRecords = () => records.flush().catch(err => console.error('Siege match sync:', err.message));
setInterval(flushRecords, 15000).unref();
function saveRecord(match) {
  const saved = records.save(match);
  if (saved) void flushRecords();
  return saved;
}
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
async function smallJson(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 4096) return null;
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts)); } catch { return null; }
}
async function handleRecords(req, res, url) {
  if (url.pathname === '/auth/leaderboard' && req.method === 'GET') {
    json(res, 200, { initialRating: INITIAL_RATING, players: records.leaderboard() }); return true;
  }
  if (url.pathname !== '/auth/records') return false;
  if (req.method !== 'GET' && req.method !== 'POST') { json(res, 405, {}); return true; }
  if (req.method === 'POST' && (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))) {
    json(res, 403, {}); return true;
  }
  const user = await auth.verifiedUser(req);
  if (!user) { json(res, 401, {}); return true; }
  const profile = () => ({ rating: records.rating(user.id), ...records.areaSummary(user.id), modes: records.profile(user.id) });
  if (req.method === 'GET') { json(res, 200, profile()); return true; }
  const data = await smallJson(req);
  if (typeof data?.id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.id) ||
      !['expert', 'tongxuan'].includes(data.difficulty) || ![0, 1].includes(data.side)) {
    json(res, 400, {}); return true;
  }
  const end = replay(data.actions);
  if (!end) { json(res, 422, {}); return true; }
  saveRecord({ id: 'ai:' + user.id + ':' + data.id, mode: 'pve', difficulty: data.difficulty,
    end, actions: data.actions, players: [{ userId: user.id, side: data.side }],
    verification: 'legal-replay' });
  json(res, 200, profile());
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (await handleRecords(req, res, url)) return;
    if (await auth.handle(req, res, url)) return;
    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return;
    }
    res.writeHead(404); res.end();
  } catch {
    if (!res.headersSent) res.writeHead(503);
    res.end();
  }
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
let upgrading = 0;
server.on('upgrade', async (req, socket, head) => {
  if (req.url !== '/ws' || req.headers.origin !== origin || wss.clients.size + upgrading >= 256) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
  }
  upgrading++;
  const onError = () => socket.destroy();
  socket.on('error', onError);
  try {
    const user = await auth.verifiedUser(req);
    if (!socket.destroyed) {
      socket.removeListener('error', onError);
      wss.handleUpgrade(req, socket, head, ws => { ws.user = user; wss.emit('connection', ws); });
    }
  } catch { socket.destroy(); } finally { upgrading--; }
});
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) ws.terminate();
    else { ws.alive = false; ws.ping(); }
  }
}, 30000);
heartbeat.unref();

const rooms = new Map();
const seated = new Map();
const queue = new Map();
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECONNECT_MS = 30000;

function generateRoomCode() {
  let code;
  do { code = Array.from({ length: 5 }, () => CHARS[randomInt(CHARS.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

function send(ws, data) {
  if (ws?.readyState === 1 && ws.bufferedAmount < 256 * 1024) ws.send(JSON.stringify(data));
}

function broadcast(room, data, exceptWs = null) {
  for (const p of room.players) if (p.ws !== exceptWs) send(p.ws, data);
}

function sideOf(room, seat) { return room.hostBlue ? 1 - seat : seat; }
function ready(room) { return room.players.length === 2 && room.players.every(p => p.ws?.readyState === 1); }
function stateMessage(room) {
  return { type: 'sync', matchId: room.id, ply: room.actions.length, ready: ready(room),
    clock: room.clock.snapshot(), ranked: room.ranked, finishReason: room.finishReason,
    seats: room.players.map(p => ({ username: p.user?.username ?? '游客', rating: p.rating })),
    ratingChanges: room.ratingChanges,
    state: view(room.board, room.hostBlue, room.end, room.preview) };
}
function createRoom(quick = false) {
  const room = { code: generateRoomCode(), id: randomUUID(), quick, ranked: false, hostBlue: quick && !!randomInt(2),
    players: [], board: E.newGame(), actions: [], end: null, preview: null, clock: createRoomClock() };
  rooms.set(room.code, room);
  return room;
}
function attach(room, p, ws) {
  p.ws = ws;
  ws.currentRoom = room.code;
  ws.playerIndex = room.players.indexOf(p);
  if (p.user) seated.set(p.user.id, room);
}
function seat(room, ws) {
  const p = { user: ws.user, rating: ws.user ? records.rating(ws.user.id) : null };
  room.players.push(p);
  attach(room, p, ws);
}
function announce(room, index, type) {
  const opponent = room.players[1 - index];
  send(room.players[index].ws, { type, roomCode: room.code, playerIndex: index, quick: room.quick,
    ranked: room.ranked, opponentName: opponent ? opponent.user?.username || '游客' : null });
}
function clearTurn(room, at) {
  clearTimeout(room.turnTimer);
  room.clock.pause(at);
}
function expireTurn(room, at = performance.now()) {
  if (room.end || room.clock.remaining(at) !== 0) return false;
  settle(room, { winner: 1 - room.board.currentPlayer }, 'timeout');
  return true;
}
function armTurn(room, { newTurn = false, at = performance.now() } = {}) {
  clearTurn(room, at);
  if (room.end || !ready(room)) return;
  room.clock.start(sideOf(room, room.board.currentPlayer), { newTurn, at });
  const check = () => {
    if (!expireTurn(room)) room.turnTimer = setTimeout(check, Math.ceil(room.clock.remaining()));
  };
  room.turnTimer = setTimeout(check, Math.ceil(room.clock.remaining()));
}
function settle(room, end, reason = null, tell = true) {
  if (room.end) return;
  if (reason === 'resign' || reason === 'timeout' || reason === 'disconnect') {
    end = { ...end, ...forfeitedAreas(room.board, end.winner) };
  }
  room.end = end;
  room.finishReason = reason;
  room.preview = null;
  clearTurn(room);
  const players = room.players.map((p, index) => ({ userId: p.user?.id, username: p.user?.username, side: sideOf(room, index) }));
  if (!reason || reason === 'timeout' || room.ranked) {
    try {
      const before = room.ranked ? players.map(p => records.rating(p.userId)) : [];
      if (saveRecord({ id: room.id, mode: 'p2p', end, actions: room.actions, players,
        verification: 'server', ranked: room.ranked, finishReason: reason }) && room.ranked) {
        room.ratingChanges = Object.fromEntries(players.map((p, i) => {
          room.players[i].rating = records.rating(p.userId);
          return [p.side, room.players[i].rating - before[i]];
        }));
      }
    } catch (e) {
      console.error('Saving Siege room result:', e.message);
      broadcast(room, { type: 'error', message: '本局战绩保存失败，请联系站点管理员' });
    }
  }
  if (tell) broadcast(room, stateMessage(room));
}
function closeRoom(room) {
  clearTurn(room);
  rooms.delete(room.code);
  for (const p of room.players) {
    clearTimeout(p.disconnectTimer);
    if (p.user && seated.get(p.user.id) === room) seated.delete(p.user.id);
    if (p.ws) {
      p.ws.currentRoom = null;
      p.ws.playerIndex = null;
    }
  }
}
function closeWithNotice(room, message) {
  broadcast(room, { type: 'room_closed', message });
  closeRoom(room);
}
function withdraw(ws) {
  if (ws.user && queue.get(ws.user.id) === ws) queue.delete(ws.user.id);
}
function leaveRoom(ws, disconnected = false) {
  withdraw(ws);
  const room = rooms.get(ws.currentRoom);
  if (!room || room.players[ws.playerIndex]?.ws !== ws) return;
  const index = ws.playerIndex;
  const p = room.players[index];
  expireTurn(room);
  if (room.ranked && !room.end) {
    if (disconnected) {
      if (p.hadReconnectGrace && room.players[1 - index].ws?.readyState === 1) {
        settle(room, { winner: sideOf(room, 1 - index) }, 'disconnect');
        closeWithNotice(room, '对局已结算，房间已关闭。');
        return;
      }
      p.hadReconnectGrace = true;
      p.ws = null;
      room.preview = null;
      ws.currentRoom = null;
      ws.playerIndex = null;
      clearTurn(room);
      const reconnectDeadline = Date.now() + RECONNECT_MS;
      p.disconnectTimer = setTimeout(() => {
        if (room.players[1 - index].ws?.readyState !== 1) {
          closeRoom(room);
        } else {
          settle(room, { winner: sideOf(room, 1 - index) }, 'disconnect');
        }
      }, RECONNECT_MS);
      broadcast(room, { type: 'opponent_disconnected', reconnectDeadline });
      broadcast(room, stateMessage(room));
      return;
    }
    settle(room, { winner: sideOf(room, 1 - index) }, 'resign');
  }
  closeWithNotice(room, room.finishReason ? '对局已结算，房间已关闭。' : '玩家已离开，房间已关闭。');
}

wss.on('connection', ws => {
  ws.currentRoom = null;
  ws.playerIndex = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => ws.terminate());
  let windowStart = Date.now(), messages = 0;
  const error = message => send(ws, { type: 'error', message });
  ws.on('message', raw => {
    if (Date.now() - windowStart >= 10000) { windowStart = Date.now(); messages = 0; }
    if (++messages > 100) { ws.close(1008, 'Too many messages'); return; }
    try {
      const msg = JSON.parse(raw.toString());
      if (!msg || typeof msg !== 'object') return;
      const room = rooms.get(ws.currentRoom);
      const reserved = ws.user && seated.get(ws.user.id);
      if (msg.type === 'resume') {
        if (!room && reserved?.code === msg.roomCode && reserved.ranked) {
          const index = reserved.players.findIndex(p => p.user.id === ws.user.id && !p.ws);
          if (index >= 0) {
            const p = reserved.players[index];
            clearTimeout(p.disconnectTimer);
            attach(reserved, p, ws);
            announce(reserved, index, 'resumed');
            if (ready(reserved)) armTurn(reserved);
            broadcast(reserved, stateMessage(reserved));
            return;
          }
        }
        if (!room && reserved?.code === msg.roomCode && reserved.ranked) {
          error('原连接尚未关闭，请稍后重试。'); return;
        }
        error('无法恢复这场对局，请返回大厅查看战绩。'); return;
      }
      if (msg.type === 'cancel_match') {
        withdraw(ws);
        send(ws, { type: 'queue', waiting: false }); return;
      }
      if (['quick_match', 'create', 'join'].includes(msg.type)) {
        if (room || reserved) { error('请先结束或退出当前房间。'); return; }
        if (ws.user && queue.has(ws.user.id) && queue.get(ws.user.id) !== ws) { error('该账号已在另一个页面匹配。'); return; }
        if (msg.type === 'quick_match') {
          if (!ws.user) { error('快速匹配需要登录玄天账号。'); return; }
          for (const [id, other] of queue) {
            if (other.readyState !== 1 || seated.has(id)) { queue.delete(id); continue; }
            if (other === ws) continue;
            withdraw(other); withdraw(ws);
            const match = createRoom(true);
            seat(match, other); seat(match, ws);
            match.ranked = true;
            announce(match, 0, 'matched'); announce(match, 1, 'matched');
            armTurn(match);
            broadcast(match, stateMessage(match));
            return;
          }
          queue.set(ws.user.id, ws);
          send(ws, { type: 'queue', waiting: true }); return;
        }
        if (msg.type === 'create') {
          withdraw(ws);
          const created = createRoom();
          seat(created, ws);
          announce(created, 0, 'created');
          send(ws, stateMessage(created)); return;
        }
        const target = typeof msg.roomCode === 'string' && rooms.get(msg.roomCode.toUpperCase());
        if (!target || target.quick) { error('房间不存在'); return; }
        if (target.players.length !== 1 || target.players[0].ws.readyState !== 1) { error('房间不可加入'); return; }
        withdraw(ws);
        seat(target, ws);
        target.ranked = target.players.every(p => !!p.user);
        announce(target, 1, 'joined'); announce(target, 0, 'opponent_joined');
        armTurn(target);
        broadcast(target, stateMessage(target)); return;
      }

      if (msg.type === 'leave') { leaveRoom(ws); return; }
      if (!room) return;
      if (msg.type === 'sync_request') { send(ws, stateMessage(room)); return; }
      if (msg.type === 'reset' || msg.type === 'reset_request') { error('联机房间不支持重开棋局。'); return; }
      if (msg.matchId !== room.id || msg.ply !== room.actions.length || room.end || !ready(room)) return;
      const receivedAt = performance.now();
      if (expireTurn(room, receivedAt)) return;
      if (msg.type === 'swap' && !room.quick && !room.actions.length && !room.preview) {
        room.hostBlue = !room.hostBlue;
        armTurn(room, { at: receivedAt });
        broadcast(room, stateMessage(room)); return;
      }
      const side = sideOf(room, ws.playerIndex);
      if (side !== room.board.currentPlayer) return;
      if (msg.type === 'sync') {
        const preview = readPreview(room.board, msg.state);
        if (preview) {
          room.preview = preview;
          broadcast(room, stateMessage(room), ws);
        }
        return;
      }
      if (msg.type === 'play') {
        if (!Number.isInteger(msg.action) || !E.legalActions(room.board, side).includes(msg.action)) {
          send(ws, stateMessage(room));
          error('着法无效，已恢复服务器棋局'); return;
        }
        const count = room.board.turnCount;
        clearTurn(room, receivedAt);
        E.applyAction(room.board, side, msg.action);
        room.actions.push(msg.action);
        room.preview = null;
        const end = E.terminalInfo(room.board);
        if (end) {
          room.board.currentPlayer = side;
          room.board.turnCount = count;
          settle(room, end);
        } else {
          armTurn(room, { newTurn: true });
          broadcast(room, stateMessage(room));
        }
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) console.error('Siege room:', err.message);
    }
  });
  ws.on('close', () => leaveRoom(ws, true));
});
server.listen(PORT, HOST, () => {
  const { port } = server.address();
  console.log('Siege listening on', port);
  if (process.connected) process.send({ type: 'listening', port });
});
