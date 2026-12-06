import { createServer, IncomingMessage, Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { Config } from './config.js';
import { Hub } from './hub.js';
import { Rooms } from './rooms.js';

const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface LyciusServer {
  http: Server;
  wss: WebSocketServer;
  rooms: Rooms;
  /** Port actually listened on (useful when started on port 0 in tests). */
  port(): number;
  close(): Promise<void>;
}

/**
 * The Node server: GET /health for monitoring, and the WebSocket endpoint at
 * /ws, where each connection is handed to the hub (see hub.ts).
 */
export function startServer(config: Config): Promise<LyciusServer> {
  const hub = new Hub({ version: VERSION, maxRooms: config.maxRooms, handshakeSeconds: config.handshakeSeconds, maxConnections: config.maxConnections, rejoinSeconds: config.rejoinSeconds });
  const http = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(hub.health()));
      return;
    }
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(hub.stats()));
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
      config.allowedOrigins.length === 0 || config.allowedOrigins.includes(info.origin),
  });

  wss.on('connection', (ws) => {
    const handle = hub.connect({
      send: (text) => { if (ws.readyState === WebSocket.OPEN) ws.send(text); },
      close: (code, reason) => ws.close(code, reason),
    });
    ws.on('message', (data) => handle.message(data.toString()));
    ws.on('close', () => handle.closed());
  });

  return new Promise((resolve) => {
    http.listen(config.port, () => {
      resolve({
        http, wss, rooms: hub.rooms,
        port: () => (http.address() as { port: number }).port,
        close: () => new Promise((done) => {
          hub.close();
          for (const c of wss.clients) c.terminate();
          wss.close(() => http.close(() => done()));
        }),
      });
    });
  });
}
