import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';
import { LyciusServer, startServer } from '../src/server.js';

let server: LyciusServer;
const ORIGIN = 'http://localhost:5174';

beforeAll(async () => {
  server = await startServer({ ...loadConfig({}), port: 0, handshakeSeconds: 1 });
});
afterAll(() => server.close());

/** Open a socket and collect the first message and the close code. */
function talk(send: unknown, origin = ORIGIN): Promise<{ first: any; code: number | null }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port()}/ws`, { origin });
    let first: any = null;
    ws.on('open', () => { if (send !== undefined) ws.send(JSON.stringify(send)); });
    ws.on('message', (d) => {
      if (first === null) first = JSON.parse(d.toString());
      if (first.t === 'welcome') ws.close();
    });
    ws.on('close', (code) => resolve({ first, code }));
    ws.on('error', (e) => (first === null ? resolve({ first: null, code: (e as any).code ?? -1 }) : reject(e)));
  });
}

describe('server', () => {
  it('reports its health', async () => {
    const res = await fetch(`http://localhost:${server.port()}/health`);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.protocol).toBe(PROTOCOL_VERSION);
    // Public: no activity numbers.
    expect(body.connections).toBeUndefined();
    expect(body.rooms).toBeUndefined();
  });

  it('welcomes a game that speaks its protocol', async () => {
    const { first } = await talk({ t: 'hello', protocol: PROTOCOL_VERSION, game: 'lycius' });
    expect(first.t).toBe('welcome');
    expect(first.protocol).toBe(PROTOCOL_VERSION);
  });

  it('refuses a game with another protocol version, saying why', async () => {
    const { first, code } = await talk({ t: 'hello', protocol: PROTOCOL_VERSION + 1, game: 'lycius' });
    expect(first.t).toBe('error');
    expect(first.code).toBe('protocol');
    expect(code).toBe(4001);
  });

  it('answers malformed messages with an error', async () => {
    const ws = new WebSocket(`ws://localhost:${server.port()}/ws`, { origin: ORIGIN });
    const msg = await new Promise<any>((resolve) => {
      ws.on('open', () => ws.send('not json'));
      ws.on('message', (d) => resolve(JSON.parse(d.toString())));
    });
    ws.close();
    expect(msg.code).toBe('bad-message');
  });

  it('closes connections that never say hello', async () => {
    const { first, code } = await talk(undefined);
    expect(first.code).toBe('handshake');
    expect(code).toBe(4000);
  });

  it('refuses pages from other origins', async () => {
    const { first } = await talk({ t: 'hello', protocol: PROTOCOL_VERSION, game: 'x' }, 'https://evil.example');
    expect(first).toBeNull();
  });
});

describe('capacity', () => {
  it('tells newcomers the server is unavailable when it is full', async () => {
    const small = await startServer({ ...loadConfig({}), port: 0, maxConnections: 1 });
    const open = (): Promise<WebSocket> => new Promise((r) => { const ws = new WebSocket(`ws://localhost:${small.port()}/ws`, { origin: ORIGIN }); ws.on('open', () => r(ws)); });
    const first = await open();
    const second = new WebSocket(`ws://localhost:${small.port()}/ws`, { origin: ORIGIN });
    const msg = await new Promise<any>((r) => second.on('message', (d) => r(JSON.parse(d.toString()))));
    expect(msg.code).toBe('unavailable');
    first.close();
    await small.close();
  });
});
