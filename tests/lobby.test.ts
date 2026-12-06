import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { PROTOCOL_VERSION, ServerMessage } from '../src/protocol.js';
import { LyciusServer, startServer } from '../src/server.js';

let server: LyciusServer;

beforeAll(async () => {
  // A one-second grace period, so tests of dropped connections stay quick.
  server = await startServer({ ...loadConfig({}), port: 0, rejoinSeconds: 1 });
});
afterAll(() => server.close());

/** A test player: sends messages and waits for the ones it expects. */
class Player {
  ws: WebSocket;
  inbox: ServerMessage[] = [];
  private waiters: (() => void)[] = [];

  constructor() {
    this.ws = new WebSocket(`ws://localhost:${server.port()}/ws`, { origin: 'http://localhost:5174' });
    this.ws.on('message', (d) => {
      this.inbox.push(JSON.parse(d.toString()));
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async connect(): Promise<Player> {
    const p = new Player();
    await new Promise((r) => p.ws.on('open', r));
    p.send({ t: 'hello', protocol: PROTOCOL_VERSION, game: 'lycius' });
    await p.next('welcome');
    return p;
  }

  send(m: unknown) { this.ws.send(JSON.stringify(m)); }

  /** The first message of type `t` not yet taken (waits for it). */
  async next<T extends ServerMessage['t']>(t: T, where: (m: Extract<ServerMessage, { t: T }>) => boolean = () => true): Promise<Extract<ServerMessage, { t: T }>> {
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === t && where(m as Extract<ServerMessage, { t: T }>));
      if (i >= 0) return this.inbox.splice(i, 1)[0] as Extract<ServerMessage, { t: T }>;
      await new Promise<void>((r, rej) => {
        const to = setTimeout(() => rej(new Error(`timed out waiting for ${t}`)), 3000);
        this.waiters.push(() => { clearTimeout(to); r(); });
      });
    }
  }

  /** The latest room state. */
  async room() {
    await new Promise((r) => setTimeout(r, 40));
    const rooms = this.inbox.filter((m) => m.t === 'room');
    if (!rooms.length) return this.next('room');
    this.inbox = this.inbox.filter((m) => m.t !== 'room');
    return rooms[rooms.length - 1] as Extract<ServerMessage, { t: 'room' }>;
  }

  close() { this.ws.close(); }
}

/** Two players in one room, both ready; returns them and the code. */
async function twoInRoom() {
  const a = await Player.connect();
  a.send({ t: 'create', name: 'Ada' });
  const { code } = await a.next('room');
  const b = await Player.connect();
  b.send({ t: 'join', code, name: 'Bo' });
  await b.next('room');
  b.send({ t: 'ready', ready: true });
  await a.room();
  return { a, b, code };
}

describe('lobby', () => {
  it('creates a room with a short code that a friend can join', async () => {
    const a = await Player.connect();
    a.send({ t: 'create', name: 'Ada' });
    const r = await a.next('room');
    expect(r.code).toMatch(/^[A-Z2-9]{5}$/);
    expect(r.you).toBe(0);
    expect(r.host).toBe(0);

    const b = await Player.connect();
    b.send({ t: 'join', code: r.code.toLowerCase(), name: 'Bo' });
    const rb = await b.next('room');
    expect(rb.you).toBe(1);
    expect(rb.slots.map((s) => s.name)).toEqual(['Ada', 'Bo']);
    a.close(); b.close();
  });

  it('refuses an unknown code', async () => {
    const a = await Player.connect();
    a.send({ t: 'join', code: 'ZZZZZ', name: 'Ada' });
    expect((await a.next('error')).code).toBe('no-room');
    a.close();
  });

  it('lets only the host change settings and add computer players', async () => {
    const { a, b } = await twoInRoom();
    b.send({ t: 'settings', settings: { mapType: 'cyclades' } });
    expect((await b.next('error')).code).toBe('not-host');
    a.send({ t: 'settings', settings: { mapType: 'cyclades' } });
    a.send({ t: 'addAi' });
    const r = await b.room();
    expect(r.settings).toEqual({ mapType: 'cyclades' });
    expect(r.slots.map((s) => s.kind)).toEqual(['human', 'human', 'ai']);
    // Changing the settings asks everyone to confirm again.
    expect(r.slots[1].ready).toBe(false);
    a.close(); b.close();
  });

  it('starts only when everyone is ready, then relays the same turns to all', async () => {
    const { a, b } = await twoInRoom();
    a.send({ t: 'settings', settings: { mapType: 'cyclades', seed: 42 } });
    await b.room();
    a.send({ t: 'start' });
    expect((await a.next('error')).code).toBe('not-ready');
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    const sa = await a.next('start'), sb = await b.next('start');
    expect([sa.you, sb.you]).toEqual([0, 1]);
    expect(sb.settings).toEqual({ mapType: 'cyclades', seed: 42 });

    b.send({ t: 'cmd', cmd: { type: 'stop', ids: [1] } });
    a.send({ t: 'cmd', cmd: { type: 'stop', ids: [2] } });
    const has = (m: { cmds: [number, Record<string, unknown>][] }) => m.cmds.length === 2;
    const ta = await a.next('turn', has), tb = await b.next('turn', has);
    expect(ta).toEqual(tb);
    expect(ta.cmds.map(([slot]) => slot).sort()).toEqual([0, 1]);
    a.close(); b.close();
  });

  it('repairs a desync once by rebuilding from the turns, then tells everyone if it happens again', async () => {
    const { a, b } = await twoInRoom();
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await a.next('start');
    await a.next('turn', (m) => m.tick >= 3);
    a.send({ t: 'hash', tick: 1, hash: 111 });
    b.send({ t: 'hash', tick: 1, hash: 111 });
    a.send({ t: 'hash', tick: 2, hash: 111 });
    b.send({ t: 'hash', tick: 2, hash: 222 });
    // First time: everyone rebuilds from the first tick.
    const ra = await a.next('resume'), rb = await b.next('resume');
    expect([ra.reason, rb.reason, ra.from, rb.you]).toEqual(['resync', 'resync', 0, 1]);
    await a.next('turn', (m) => m.tick >= 4);
    a.send({ t: 'hash', tick: 4, hash: 1 });
    b.send({ t: 'hash', tick: 4, hash: 2 });
    const d = await b.next('desync');
    expect(d.tick).toBe(4);
    a.close(); b.close();
  });

  it('surrenders a player who leaves a running game, for everyone at the same tick', async () => {
    const { a, b } = await twoInRoom();
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await a.next('start');
    b.send({ t: 'leave' });
    const left = await a.next('left');
    expect(left.slot).toBe(1);
    const t = await a.next('turn', (m) => m.cmds.some(([, c]) => c.type === 'surrender'));
    expect(t.cmds).toContainEqual([1, { type: 'surrender' }]);
    a.close();
  });

  it('closes an empty room and hands the host to the next player', async () => {
    const { a, b } = await twoInRoom();
    const before = server.rooms.count;
    a.close();
    const r = await b.next('room', (m) => m.slots.length === 1);
    expect(r.host).toBe(0);
    b.close();
    await new Promise((res) => setTimeout(res, 50));
    expect(server.rooms.count).toBe(before - 1);
  });

  it('counts games, players and play time (numbers only)', async () => {
    const before = await (await fetch(`http://localhost:${server.port()}/stats`)).json();
    const { a, b } = await twoInRoom();
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await a.next('start');
    const during = await (await fetch(`http://localhost:${server.port()}/stats`)).json();
    expect(during.gamesStarted).toBe(before.gamesStarted + 1);
    expect(during.players).toBe(before.players + 2);
    expect(during.now.games).toBeGreaterThanOrEqual(1);
    a.send({ t: 'leave' }); b.send({ t: 'leave' });
    // Wait (up to two seconds) for the server to record the end of the game.
    let after = before;
    for (let i = 0; i < 40 && after.gamesEnded <= before.gamesEnded; i++) {
      await new Promise((r) => setTimeout(r, 50));
      after = await (await fetch(`http://localhost:${server.port()}/stats`)).json();
    }
    expect(after.gamesEnded).toBe(before.gamesEnded + 1);
    expect(JSON.stringify(after)).not.toContain('Ada');
  });

  it('lets a player whose connection dropped rejoin and catch up', async () => {
    const a = await Player.connect();
    a.send({ t: 'create', name: 'Ada' });
    const { code } = await a.next('room');
    const b = await Player.connect();
    b.send({ t: 'join', code, name: 'Bo' });
    const seat = await b.next('seat');
    await b.next('room');
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await b.next('start');
    a.send({ t: 'cmd', cmd: { type: 'stop', ids: [7] } });
    const withCmd = await a.next('turn', (m) => m.cmds.length > 0);
    b.close();
    expect((await a.next('away')).name).toBe('Bo');
    // Back with the seat token, after a page reload (from the first tick).
    const b2 = await Player.connect();
    b2.send({ t: 'rejoin', code, token: seat.token, from: 0 });
    const r = await b2.next('resume');
    expect(r.reason).toBe('rejoin');
    expect(r.you).toBe(1);
    expect(r.turns).toContainEqual([withCmd.tick, withCmd.cmds]);
    expect(r.tick).toBeGreaterThanOrEqual(withCmd.tick);
    expect((await a.next('back')).name).toBe('Bo');
    // A wrong token gets nothing.
    const c = await Player.connect();
    c.send({ t: 'rejoin', code, token: 'nope', from: 0 });
    expect((await c.next('error')).code).toBe('no-seat');
    a.close(); b2.close(); c.close();
  });

  it('surrenders a player who does not come back in time', async () => {
    const { a, b } = await twoInRoom();
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await a.next('start');
    b.close();
    await a.next('away');
    const t = await a.next('turn', (m) => m.cmds.some(([, c]) => c.type === 'surrender'));
    expect(t.cmds).toContainEqual([1, { type: 'surrender' }]);
    expect((await a.next('left')).slot).toBe(1);
    a.close();
  });

  it('lists open games, unless the host hides theirs', async () => {
    const a = await Player.connect();
    a.send({ t: 'create', name: 'Listed', listed: true });
    const { code } = await a.next('room');
    a.send({ t: 'settings', settings: { mapType: 'cyclades' } });
    const h = await Player.connect();
    h.send({ t: 'create', name: 'Hidden', listed: false });
    const hidden = await h.next('room');
    const v = await Player.connect();
    v.send({ t: 'list' });
    const games = (await v.next('games')).games;
    expect(games.find((g) => g.code === code)).toMatchObject({ host: 'Listed', players: 1, max: 4, mapType: 'cyclades' });
    expect(games.some((g) => g.code === hidden.code)).toBe(false);
    a.close(); h.close(); v.close();
  });

  it('in update mode, no new games start but running ones carry on', async () => {
    const { a, b } = await twoInRoom();
    b.send({ t: 'ready', ready: true });
    await a.room();
    a.send({ t: 'start' });
    await a.next('start');
    const lobby = await Player.connect();
    lobby.send({ t: 'create', name: 'Late' });
    await lobby.next('room');
    // Reach the hub through the Node server's rooms: switch on update mode.
    server.rooms.draining = true;
    const c = await Player.connect();
    c.send({ t: 'create', name: 'New' });
    expect((await c.next('error')).code).toBe('unavailable');
    const before = (await a.next('turn')).tick;
    expect((await a.next('turn', (m) => m.tick > before + 2)).tick).toBeGreaterThan(before);
    server.rooms.draining = false;
    a.close(); b.close(); lobby.close(); c.close();
  });
});
