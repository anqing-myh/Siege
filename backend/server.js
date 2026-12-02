const { WebSocketServer } = require('ws');
const http = require('http');

const { randomInt } = require('node:crypto');
const { createAuth } = require('./auth');
const PORT = Number(process.env.PORT ?? 3400);
const HOST = process.env.HOST || '127.0.0.1';
const origin = new URL(process.env.PUBLIC_ORIGIN || 'http://127.0.0.1:' + PORT).origin;
const auth = createAuth({
  origin, authOrigin: process.env.XUANTIAN_AUTH_ORIGIN || 'https://www.xuantiangame.com',
  clientId: process.env.XUANTIAN_CLIENT_ID || 'siege', secret: process.env.XUANTIAN_CLIENT_SECRET,
  callback: process.env.XUANTIAN_REDIRECT_URI || origin + '/auth/callback'
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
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
  if (host) send(host.ws, { type: 'opponent_left' });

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

        rooms.set(code, {
          players: [{ ws, playerIndex: 0 }],
          state: msg.state || null
        });

        ws.currentRoom = code;
        ws.playerIndex = 0;

        send(ws, {
          type: 'created',
          roomCode: code,
          playerIndex: 0
        });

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

        if (room.state) {
          send(ws, {
            type: 'sync',
            from: 0,
            state: room.state
          });
        }

        return;
      }

      if (msg.type === 'leave') {
        leaveRoom(ws);
        return;
      }

      if (!ws.currentRoom || !rooms.has(ws.currentRoom)) return;

      const room = rooms.get(ws.currentRoom);

      if (msg.type === 'sync_request') {
        if (room.state) send(ws, { type: 'sync', state: room.state });
        return;
      }
      if (msg.type === 'sync') {
        if (msg.state) {
          room.state = msg.state;
        }

        broadcast(room, {
          type: 'sync',
          from: ws.playerIndex,
          state: room.state
        }, ws);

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
