import { parseClient, PROTOCOL_VERSION, ServerMessage } from './protocol.js';
import { Peer, RoomEvents, Rooms } from './rooms.js';

/** A WebSocket as the hub sees it: any server or runtime can provide one. */
export interface Connection {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** What a runtime does with each connection: pass on its messages, and say when it closes. */
export interface ConnectionHandle {
  message(text: string): void;
  closed(): void;
}

export interface HubOptions {
  /** Server version reported in `welcome` and `/health`. */
  version: string;
  maxRooms: number;
  /** Seconds a new connection has to say hello. */
  handshakeSeconds: number;
  /** Most connections at once; beyond that, newcomers are told the server is unavailable. */
  maxConnections: number;
  /** Optional: told when games start and end, for hosts that keep statistics. */
  events?: RoomEvents;
  /** Optional: told whenever someone connects (with how many are connected now). */
  connected?(open: number): void;
}

/** Counts since the server started. Only numbers: nothing about who played. */
export interface HubStats {
  since: string;
  connections: number;
  peakConnections: number;
  gamesStarted: number;
  gamesEnded: number;
  /** People in started games (one per player per game). */
  players: number;
  minutesPlayed: number;
  peakGames: number;
}

/** What players are told when the server can't take them. */
export const UNAVAILABLE = 'Online play is not available at the moment. Please try again later.';

/** Most messages one connection may send per second; beyond that they are dropped. */
const MAX_MESSAGES_PER_SECOND = 60;

const ERROR_TEXT: Record<string, string> = {
  'not-host': 'Only the host can do that.',
  'not-ready': 'Everyone must be ready, there must be at least two players, and at least two teams.',
  started: 'The game has already started.',
  full: 'The game is full.',
  'bad-message': 'That request was not valid.',
  'no-room': 'You are not in a game.',
};

/**
 * Everything the server does with connected players, independent of how the
 * WebSocket is served: the handshake (see protocol.ts), rate limits, and
 * creating, joining and playing in rooms (see rooms.ts). `server.ts` runs it
 * on Node; other runtimes can wrap it the same way.
 */
export class Hub {
  readonly rooms: Rooms;
  private open = 0;
  private counts: HubStats = {
    since: new Date().toISOString(), connections: 0, peakConnections: 0,
    gamesStarted: 0, gamesEnded: 0, players: 0, minutesPlayed: 0, peakGames: 0,
  };

  constructor(private opts: HubOptions) {
    const outer = opts.events ?? {};
    this.rooms = new Rooms(opts.maxRooms, {
      gameStarted: (players, humans) => {
        this.counts.gamesStarted++;
        this.counts.players += humans;
        this.counts.peakGames = Math.max(this.counts.peakGames, this.rooms.playing);
        outer.gameStarted?.(players, humans);
      },
      gameEnded: (minutes, humans) => {
        this.counts.gamesEnded++;
        this.counts.minutesPlayed += minutes;
        outer.gameEnded?.(minutes, humans);
      },
    });
  }

  /** Counts since the server started, and what is happening now. */
  stats(): HubStats & { now: { connections: number; rooms: number; games: number } } {
    return { ...this.counts, minutesPlayed: Math.round(this.counts.minutesPlayed), now: { connections: this.open, rooms: this.rooms.count, games: this.rooms.playing } };
  }

  get connections() { return this.open; }

  /** Health report for monitoring. */
  health() {
    return { ok: true, server: 'lycius-server', version: this.opts.version, protocol: PROTOCOL_VERSION, connections: this.open, rooms: this.rooms.count, games: this.rooms.playing };
  }

  /** A new connection: returns what to call with its messages and when it closes. */
  connect(conn: Connection): ConnectionHandle {
    const send = (m: ServerMessage) => { try { conn.send(JSON.stringify(m)); } catch { /* already closed */ } };
    if (this.open >= this.opts.maxConnections) {
      send({ t: 'error', code: 'unavailable', message: UNAVAILABLE });
      conn.close(4003, 'unavailable');
      return { message: () => {}, closed: () => {} };
    }
    this.open++;
    this.counts.connections++;
    this.counts.peakConnections = Math.max(this.counts.peakConnections, this.open);
    this.opts.connected?.(this.open);
    const peer: Peer = { name: '', room: null, send };
    let greeted = false;
    let closed = false;
    let budget = MAX_MESSAGES_PER_SECOND, budgetAt = Date.now();
    const timer = setTimeout(() => {
      if (greeted) return;
      send({ t: 'error', code: 'handshake', message: 'No hello received.' });
      conn.close(4000, 'handshake');
    }, this.opts.handshakeSeconds * 1000);
    const rooms = this.rooms;

    return {
      message: (text: string) => {
        const now = Date.now();
        if (now - budgetAt >= 1000) { budget = MAX_MESSAGES_PER_SECOND; budgetAt = now; }
        if (--budget < 0) return;
        const msg = parseClient(text);
        if (!msg) {
          send({ t: 'error', code: 'bad-message', message: 'Unknown or malformed message.' });
          return;
        }
        if (msg.t === 'hello') {
          if (msg.protocol !== PROTOCOL_VERSION) {
            send({
              t: 'error', code: 'protocol',
              message: `This server speaks protocol ${PROTOCOL_VERSION}, the game speaks ${msg.protocol}. Reload the game to update it.`,
            });
            conn.close(4001, 'protocol');
            return;
          }
          greeted = true;
          clearTimeout(timer);
          send({ t: 'welcome', protocol: PROTOCOL_VERSION, server: 'lycius-server', version: this.opts.version });
          return;
        }
        if (!greeted) {
          send({ t: 'error', code: 'handshake', message: 'Say hello first.' });
          return;
        }
        switch (msg.t) {
          case 'create': {
            if (peer.room) peer.room.leave(peer);
            peer.name = msg.name;
            if (!rooms.create(peer)) send({ t: 'error', code: 'unavailable', message: UNAVAILABLE });
            else peer.room!.handle(peer, { t: 'ready', ready: false });
            return;
          }
          case 'join': {
            const room = rooms.get(msg.code);
            if (!room) { send({ t: 'error', code: 'no-room', message: `No game with the code ${msg.code}.` }); return; }
            if (peer.room) peer.room.leave(peer);
            peer.name = msg.name;
            const err = room.join(peer);
            if (err) send({ t: 'error', code: err, message: err === 'full' ? 'That game is full.' : 'That game has already started.' });
            return;
          }
          case 'leave':
            peer.room?.leave(peer);
            return;
        }
        if (!peer.room) { send({ t: 'error', code: 'no-room', message: 'Create or join a game first.' }); return; }
        const err = peer.room.handle(peer, msg);
        if (err) send({ t: 'error', code: err, message: ERROR_TEXT[err] });
      },
      closed: () => {
        if (closed) return;
        closed = true;
        this.open--;
        clearTimeout(timer);
        peer.room?.leave(peer);
      },
    };
  }

  close() {
    this.rooms.closeAll();
  }
}
