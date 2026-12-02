const { WebSocketServer } = require('ws');
const http = require('http');

const { randomInt, randomUUID } = require('node:crypto');
const { createAuth } = require('./auth');
const PORT = Number(process.env.PORT ?? 3400);
const HOST = process.env.HOST || '127.0.0.1';
const origin = new URL(process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:' + PORT).origin;
const { E, replay, view, readPreview } = require('./matches');
const { openRecords } = require('./records');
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
  if (records.save(match)) void flushRecords();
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
  if (url.pathname !== '/auth/records') return false;
  if (req.method !== 'GET' && req.method !== 'POST') { json(res, 405, {}); return true; }
  if (req.method === 'POST' && (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))) {
    json(res, 403, {}); return true;
  }
  const user = await auth.verifiedUser(req);
  if (!user) { json(res, 401, {}); return true; }
  if (req.method === 'GET') { json(res, 200, { modes: records.profile(user.id) }); return true; }
  const data = await smallJson(req);
  if (typeof data?.id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.id) ||
      !['expert', 'tongxuan'].includes(data.difficulty) || ![0, 1].includes(data.side)) {
    json(res, 400, {}); return true;
  }
  const end = replay(data.actions);
  if (!end) { json(res, 422, {}); return true; }
  saveRecord({ id: 'ai:' + user.id + ':' + data.id, mode: 'pve', difficulty: data.difficulty,
    winner: end.winner, actions: data.actions, players: [{ userId: user.id, side: data.side }],
    verification: 'legal-replay' });
  json(res, 200, { modes: records.profile(user.id) });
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
function newMatch(room) {
  room.id = randomUUID();
  room.board = E.newGame();
  room.actions = [];
  room.end = null;
  room.preview = null;
}
function stateMessage(room) {
  return { type: 'sync', matchId: room.id, ply: room.actions.length, state: view(room.board, room.hostBlue, room.end, room.preview) };
}
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += CHARS[randomInt(CHARS.length)];
  }
  return code;
}

function send(ws, data) {
  if (ws && ws.readyState === 1 && ws.bufferedAmount < 256 * 1024) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(room, data, exceptWs = null) {
  for (const p of room.players) {
    if (p.ws !== exceptWs) send(p.ws, data);
  }
}

function leaveRoom(ws) {
  const code = ws.currentRoom;
  if (!code || !rooms.has(code)) return;

  const room = rooms.get(code);

  if (ws.playerIndex === 0) {
    broadcast(room, { type: 'room_closed', reason: 'host_left' }, ws);
    for (const p of room.players) {
      p.ws.currentRoom = null;
      p.ws.playerIndex = null;
    }
    rooms.delete(code);
    return;
  }

  room.players = room.players.filter(p => p.ws !== ws);

  const host = room.players.find(p => p.playerIndex === 0);
  if (host) {
    send(host.ws, { type: 'opponent_left' });
    newMatch(room);
    send(host.ws, stateMessage(room));
  }

  ws.currentRoom = null;
  ws.playerIndex = null;
}

wss.on('connection', (ws) => {
  ws.currentRoom = null;
  ws.playerIndex = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => ws.terminate());
  let windowStart = Date.now(), messages = 0;
  ws.on('message', (raw) => {
    if (Date.now() - windowStart >= 10000) { windowStart = Date.now(); messages = 0; }
    if (++messages > 100) { ws.close(1008, 'Too many messages'); return; }
    try {
      const msg = JSON.parse(raw.toString());

      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'create') {
        leaveRoom(ws);
        let code;
        do {
          code = generateRoomCode();
        } while (rooms.has(code));

        const room = { players: [{ ws, playerIndex: 0 }], hostBlue: false };
        newMatch(room);
        rooms.set(code, room);

        ws.currentRoom = code;
        ws.playerIndex = 0;

        send(ws, {
          type: 'created',
          roomCode: code,
          playerIndex: 0
        });
        send(ws, stateMessage(room));

        return;
      }

      if (msg.type === 'join') {
        const code = typeof msg.roomCode === 'string' && msg.roomCode.toUpperCase();

        if (!code || !rooms.has(code)) {
          send(ws, { type: 'error', message: '房间不存在' });
          return;
        }

        if (ws.currentRoom === code) return;
        const room = rooms.get(code);

        if (room.players.length >= 2) {
          send(ws, { type: 'error', message: '房间已满' });
          return;
        }

        if (ws.user && room.players.some(p => p.ws.user?.id === ws.user.id)) {
          send(ws, { type: 'error', message: '不能用同一玄天账号与自己联机' }); return;
        }
        leaveRoom(ws);
        room.players.push({ ws, playerIndex: 1 });

        ws.currentRoom = code;
        ws.playerIndex = 1;

        send(ws, {
          type: 'joined',
          roomCode: code,
          playerIndex: 1,
          opponentName: room.players[0].ws.user?.username || null
        });

        const host = room.players.find(p => p.playerIndex === 0);
        if (host) {
          send(host.ws, { type: 'opponent_joined', opponentName: ws.user?.username || null });
        }

        send(ws, stateMessage(room));

        return;
      }

      if (msg.type === 'leave') {
        leaveRoom(ws);
        return;
      }

      if (!ws.currentRoom || !rooms.has(ws.currentRoom)) return;

      const room = rooms.get(ws.currentRoom);

      if (msg.type === 'sync_request') { send(ws, stateMessage(room)); return; }
      if (msg.type === 'reset' && ws.playerIndex === 0) {
        newMatch(room);
        broadcast(room, stateMessage(room));
        return;
      }
      if (msg.type !== 'reset_request' && (msg.matchId !== room.id || msg.ply !== room.actions.length)) return;
      if (msg.type === 'swap' && room.players.length === 2 && !room.actions.length && !room.preview) {
        room.hostBlue = !room.hostBlue;
        broadcast(room, stateMessage(room));
        return;
      }
      if (msg.type === 'sync' || msg.type === 'play') {
        const side = room.hostBlue ? 1 - ws.playerIndex : ws.playerIndex;
        if (room.players.length !== 2 || room.end || side !== room.board.currentPlayer) return;
        if (msg.type === 'sync') {
          const preview = readPreview(room.board, msg.state);
          if (preview) {
            room.preview = preview;
            broadcast(room, stateMessage(room), ws);
          }
          return;
        }
        if (!Number.isInteger(msg.action) || !E.legalActions(room.board, side).includes(msg.action)) {
          send(ws, stateMessage(room));
          send(ws, { type: 'error', message: '着法无效，已恢复服务器棋局' });
          return;
        }
        const count = room.board.turnCount;
        E.applyAction(room.board, side, msg.action);
        room.actions.push(msg.action);
        room.preview = null;
        room.end = E.terminalInfo(room.board);
        if (room.end) {
          room.board.currentPlayer = side;
          room.board.turnCount = count;
          try {
            saveRecord({ id: room.id, mode: 'p2p', winner: room.end.winner, actions: room.actions,
              players: room.players.map(p => ({ userId: p.ws.user?.id,
                side: room.hostBlue ? 1 - p.playerIndex : p.playerIndex })), verification: 'server' });
          } catch (e) {
            console.error('Saving Siege room result:', e.message);
            broadcast(room, { type: 'error', message: '本局战绩保存失败，请联系站点管理员' });
          }
        }
        broadcast(room, stateMessage(room));
        return;
      }

      if (msg.type === 'reset_request') {
        const host = room.players.find(p => p.playerIndex === 0);
        if (host) {
          send(host.ws, {
            type: 'reset_request',
            from: ws.playerIndex
          });
        }
        return;
      }

    } catch { /* Ignore malformed client packets. */ }
  });

  ws.on('close', () => {
    leaveRoom(ws);
  });
});

server.listen(PORT, HOST, () => {
  const { port } = server.address();
  console.log('Siege listening on', port);
  if (process.connected) process.send({ type: 'listening', port });
});
