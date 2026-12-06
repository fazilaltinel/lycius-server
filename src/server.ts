import { createServer, IncomingMessage, Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { Config } from './config.js';
import { parseClient, PROTOCOL_VERSION, ServerMessage } from './protocol.js';

const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface LyciusServer {
  http: Server;
  wss: WebSocketServer;
  /** Port actually listened on (useful when started on port 0 in tests). */
  port(): number;
  close(): Promise<void>;
}

const send = (ws: WebSocket, m: ServerMessage) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
};

/**
 * The HTTP server (GET /health for monitoring) with the WebSocket endpoint at
 * /ws. Each connection must complete the handshake (see protocol.ts) before
 * anything else.
 */
export function startServer(config: Config): Promise<LyciusServer> {
  const http = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server: 'lycius-server', version: VERSION, protocol: PROTOCOL_VERSION, connections: wss.clients.size }));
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
    const timer = setTimeout(() => {
      if (greeted) return;
      send(ws, { t: 'error', code: 'handshake', message: 'No hello received.' });
      ws.close(4000, 'handshake');
    }, config.handshakeSeconds * 1000);

    ws.on('message', (data) => {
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
      }
    });
    ws.on('close', () => clearTimeout(timer));
  });

  return new Promise((resolve) => {
    http.listen(config.port, () => {
      resolve({
        http, wss,
        port: () => (http.address() as { port: number }).port,
        close: () => new Promise((done) => {
          for (const c of wss.clients) c.terminate();
          wss.close(() => http.close(() => done()));
        }),
      });
    });
  });
}
