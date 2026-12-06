import { createServer, IncomingMessage, Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { Config } from './config.js';
import { parseClient, PROTOCOL_VERSION, ServerMessage } from './protocol.js';
import { Peer, Rooms } from './rooms.js';

const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface LyciusServer {
  http: Server;
  wss: WebSocketServer;
  rooms: Rooms;
  /** Port actually listened on (useful when started on port 0 in tests). */
  port(): number;
  close(): Promise<void>;
}

const ERROR_TEXT: Record<string, string> = {
  'not-host': 'Only the host can do that.',
  'not-ready': 'Everyone must be ready, there must be at least two players, and at least two teams.',
  started: 'The game has already started.',
  full: 'The game is full.',
  'bad-message': 'That request was not valid.',
  'no-room': 'You are not in a game.',
};

const send = (ws: WebSocket, m: ServerMessage) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
};

/** Most messages one connection may send per second; beyond that they are dropped. */
const MAX_MESSAGES_PER_SECOND = 60;

/**
 * The HTTP server (GET /health for monitoring) with the WebSocket endpoint at
 * /ws. Each connection must complete the handshake (see protocol.ts) before
 * anything else; then it can create or join a room (see rooms.ts).
 */
export function startServer(config: Config): Promise<LyciusServer> {
  const rooms = new Rooms(config.maxRooms);
  const http = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server: 'lycius-server', version: VERSION, protocol: PROTOCOL_VERSION, connections: wss.clients.size, rooms: rooms.count }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found\n');
  });

  const wss = new WebSocketServer({
    server: http,
    path: '/ws',
    maxPayload: 64 * 1024,
    verifyClient: (info: { origin: string; req: IncomingMessage }) =>
      (config.allowedOrigins.length === 0 || config.allowedOrigins.includes(info.origin)) && wss.clients.size < config.maxConnections,
  });

  wss.on('connection', (ws) => {
    let greeted = false;
    const peer: Peer = { name: '', room: null, send: (m) => send(ws, m) };
    let budget = MAX_MESSAGES_PER_SECOND, budgetAt = Date.now();
    const timer = setTimeout(() => {
      if (greeted) return;
      send(ws, { t: 'error', code: 'handshake', message: 'No hello received.' });
      ws.close(4000, 'handshake');
    }, config.handshakeSeconds * 1000);

    ws.on('message', (data) => {
      const now = Date.now();
      if (now - budgetAt >= 1000) { budget = MAX_MESSAGES_PER_SECOND; budgetAt = now; }
      if (--budget < 0) return;
      const msg = parseClient(data.toString());
      if (!msg) {
        send(ws, { t: 'error', code: 'bad-message', message: 'Unknown or malformed message.' });
        return;
      }
      if (msg.t === 'hello') {
        if (msg.protocol !== PROTOCOL_VERSION) {
          send(ws, {
            t: 'error', code: 'protocol',
            message: `This server speaks protocol ${PROTOCOL_VERSION}, the game speaks ${msg.protocol}. Reload the game to update it.`,
          });
          ws.close(4001, 'protocol');
          return;
        }
        greeted = true;
        clearTimeout(timer);
        send(ws, { t: 'welcome', protocol: PROTOCOL_VERSION, server: 'lycius-server', version: VERSION });
        return;
      }
      if (!greeted) {
        send(ws, { t: 'error', code: 'handshake', message: 'Say hello first.' });
        return;
      }
      switch (msg.t) {
        case 'create': {
          if (peer.room) peer.room.leave(peer);
          peer.name = msg.name;
          if (!rooms.create(peer)) send(ws, { t: 'error', code: 'busy', message: 'The server is full. Try again later.' });
          else peer.room!.handle(peer, { t: 'ready', ready: false });
          return;
        }
        case 'join': {
          const room = rooms.get(msg.code);
          if (!room) { send(ws, { t: 'error', code: 'no-room', message: `No game with the code ${msg.code}.` }); return; }
          if (peer.room) peer.room.leave(peer);
          peer.name = msg.name;
          const err = room.join(peer);
          if (err) send(ws, { t: 'error', code: err, message: err === 'full' ? 'That game is full.' : 'That game has already started.' });
          return;
        }
        case 'leave':
          peer.room?.leave(peer);
          return;
      }
      if (!peer.room) { send(ws, { t: 'error', code: 'no-room', message: 'Create or join a game first.' }); return; }
      const err = peer.room.handle(peer, msg);
      if (err) send(ws, { t: 'error', code: err, message: ERROR_TEXT[err] });
    });
    ws.on('close', () => {
      clearTimeout(timer);
      peer.room?.leave(peer);
    });
  });

  return new Promise((resolve) => {
    http.listen(config.port, () => {
      resolve({
        http, wss, rooms,
        port: () => (http.address() as { port: number }).port,
        close: () => new Promise((done) => {
          rooms.closeAll();
          for (const c of wss.clients) c.terminate();
          wss.close(() => http.close(() => done()));
        }),
      });
    });
  });
}
