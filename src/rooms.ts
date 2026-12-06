import { ClientMessage, ErrorCode, MAX_SLOTS, ServerMessage, SlotInfo, TICK_HZ } from './protocol.js';

/** A connected player, as the rooms see it. */
export interface Peer {
  send(m: ServerMessage): void;
  name: string;
  room: Room | null;
}

/** Most commands one player may send per tick; the rest are dropped. */
const MAX_CMDS_PER_TICK = 20;
/** Hash reports kept per room (ticks). */
const HASH_WINDOW = 60;

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** What a host may want to count or store. Only numbers: no names or addresses. */
export interface RoomEvents {
  /** A game started: how many players, and how many of them are people. */
  gameStarted?(players: number, humans: number): void;
  /** A started game ended (everyone left): minutes it ran, and how many people played it. */
  gameEnded?(minutes: number, humans: number): void;
}

interface Slot extends SlotInfo {
  peer: Peer | null;
  /** A human who has left a running game: surrendered, no longer reports hashes. */
  gone?: boolean;
}

/**
 * One game: its lobby, then its lockstep turns. Slot index is the player's
 * number in the game (0 is the first player, and so on).
 */
export class Room {
  readonly code: string;
  private slots: Slot[] = [];
  private host: Peer;
  private settings: Record<string, unknown> = {};
  started = false;
  private tick = 0;
  private pending: [number, Record<string, unknown>][] = [];
  private sentThisTick = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private hashes = new Map<number, Map<number, number>>();
  private desynced = false;

  private startedAt = 0;

  constructor(code: string, host: Peer, private onEmpty: (room: Room) => void, private events: RoomEvents = {}) {
    this.code = code;
    this.host = host;
    this.addHuman(host);
  }

  get size() { return this.slots.length; }
  get turn() { return this.tick; }

  private addHuman(peer: Peer) {
    const i = this.slots.length;
    this.slots.push({ kind: 'human', name: peer.name, nation: '', color: this.freeColor(), team: i + 1, ready: false, peer });
    peer.room = this;
  }

  private freeColor(): number {
    for (let c = 0; c < 16; c++) if (!this.slots.some((s) => s.color === c)) return c;
    return 0;
  }

  private slotOf(peer: Peer): number {
    return this.slots.findIndex((s) => s.peer === peer);
  }

  private info(): SlotInfo[] {
    return this.slots.map(({ kind, name, nation, color, team, difficulty, ready }) => ({ kind, name, nation, color, team, difficulty, ready }));
  }

  /** Everyone gets the room, each with their own slot number. */
  private broadcastRoom() {
    const slots = this.info();
    const host = this.slotOf(this.host);
    for (const [i, s] of this.slots.entries()) {
      s.peer?.send({ t: 'room', code: this.code, you: i, host, slots, settings: this.settings, started: this.started });
    }
  }

  private broadcast(m: ServerMessage) {
    for (const s of this.slots) if (!s.gone) s.peer?.send(m);
  }

  join(peer: Peer): ErrorCode | null {
    if (this.started) return 'started';
    if (this.slots.length >= MAX_SLOTS) return 'full';
    this.addHuman(peer);
    this.broadcastRoom();
    return null;
  }

  /** A player leaves (or disconnects). In a running game they are surrendered for everyone. */
  leave(peer: Peer) {
    const i = this.slotOf(peer);
    peer.room = null;
    if (i < 0) return;
    const s = this.slots[i];
    if (this.started) {
      s.gone = true;
      s.peer = null;
      // A command like any other, so every machine applies it at the same tick.
      this.pending.push([i, { type: 'surrender' }]);
      this.broadcast({ t: 'left', slot: i, name: s.name });
      this.checkHashes();
    } else {
      this.slots.splice(i, 1);
    }
    const humans = this.slots.filter((x) => x.kind === 'human' && x.peer);
    if (!humans.length) {
      this.stop();
      this.onEmpty(this);
      return;
    }
    if (peer === this.host) this.host = humans[0].peer!;
    if (!this.started) this.broadcastRoom();
  }

  /** Lobby and game messages from a player in this room. */
  handle(peer: Peer, m: ClientMessage): ErrorCode | null {
    const i = this.slotOf(peer);
    if (i < 0) return 'no-room';
    const isHost = peer === this.host;
    switch (m.t) {
      case 'cmd': {
        if (!this.started) return 'not-ready';
        const n = this.sentThisTick.get(i) ?? 0;
        if (n >= MAX_CMDS_PER_TICK) return null;
        this.sentThisTick.set(i, n + 1);
        this.pending.push([i, m.cmd]);
        return null;
      }
      case 'hash':
        if (!this.started) return null;
        this.recordHash(i, m.tick, m.hash);
        return null;
      case 'chat':
        this.broadcast({ t: 'chat', from: this.slots[i].name, text: m.text });
        return null;
    }
    if (this.started) return 'started';
    switch (m.t) {
      case 'slot': {
        const s = this.slots[i];
        if (m.nation !== undefined) s.nation = m.nation;
        if (m.color !== undefined && !this.slots.some((o, k) => k !== i && o.color === m.color)) s.color = m.color;
        if (m.team !== undefined) s.team = m.team;
        s.ready = false;
        break;
      }
      case 'ready':
        this.slots[i].ready = m.ready;
        break;
      case 'settings':
        if (!isHost) return 'not-host';
        this.settings = m.settings;
        for (const s of this.slots) if (s.kind === 'human') s.ready = false;
        break;
      case 'addAi': {
        if (!isHost) return 'not-host';
        if (this.slots.length >= MAX_SLOTS) return 'full';
        const n = this.slots.length;
        this.slots.push({ kind: 'ai', name: `Computer ${n}`, nation: '', color: this.freeColor(), team: n + 1, difficulty: 'moderate', ready: true, peer: null });
        break;
      }
      case 'aiSlot': {
        if (!isHost) return 'not-host';
        const s = this.slots[m.index];
        if (!s || s.kind !== 'ai') return 'bad-message';
        if (m.nation !== undefined) s.nation = m.nation;
        if (m.color !== undefined && !this.slots.some((o, k) => k !== m.index && o.color === m.color)) s.color = m.color;
        if (m.team !== undefined) s.team = m.team;
        if (m.difficulty !== undefined) s.difficulty = m.difficulty;
        break;
      }
      case 'removeSlot': {
        if (!isHost) return 'not-host';
        const s = this.slots[m.index];
        if (!s || s.kind !== 'ai') return 'bad-message';
        this.slots.splice(m.index, 1);
        break;
      }
      case 'start': {
        if (!isHost) return 'not-host';
        const humans = this.slots.filter((s) => s.kind === 'human');
        if (humans.length < 2 || humans.some((s) => !s.ready && s.peer !== this.host)) return 'not-ready';
        if (new Set(this.slots.map((s) => s.team)).size < 2) return 'not-ready';
        this.begin();
        return null;
      }
      default:
        return 'bad-message';
    }
    this.broadcastRoom();
    return null;
  }

  private begin() {
    this.started = true;
    this.startedAt = Date.now();
    this.events.gameStarted?.(this.slots.length, this.slots.filter((s) => s.kind === 'human').length);
    const slots = this.info();
    for (const [i, s] of this.slots.entries()) s.peer?.send({ t: 'start', you: i, slots, settings: this.settings });
    this.timer = setInterval(() => this.step(), 1000 / TICK_HZ);
  }

  /** One lockstep tick: everyone gets the same commands, in arrival order. */
  step() {
    this.tick++;
    const cmds = this.pending;
    this.pending = [];
    this.sentThisTick.clear();
    this.broadcast({ t: 'turn', tick: this.tick, cmds });
  }

  private recordHash(slot: number, tick: number, hash: number) {
    if (tick > this.tick || tick <= this.tick - HASH_WINDOW * 4) return;
    let at = this.hashes.get(tick);
    if (!at) {
      at = new Map();
      this.hashes.set(tick, at);
      for (const t of this.hashes.keys()) if (t < this.tick - HASH_WINDOW * 4) this.hashes.delete(t);
    }
    at.set(slot, hash);
    this.checkHashes();
  }

  /** When every human still playing has reported a tick, compare their hashes. */
  private checkHashes() {
    if (this.desynced) return;
    const playing = this.slots.map((s, i) => [s, i] as const).filter(([s]) => s.kind === 'human' && !s.gone).map(([, i]) => i);
    for (const [tick, at] of this.hashes) {
      if (!playing.every((i) => at.has(i))) continue;
      const values = new Set(playing.map((i) => at.get(i)));
      this.hashes.delete(tick);
      if (values.size > 1) {
        this.desynced = true;
        this.broadcast({ t: 'desync', tick });
        return;
      }
    }
  }

  stop() {
    if (this.timer) this.events.gameEnded?.((Date.now() - this.startedAt) / 60000, this.slots.filter((s) => s.kind === 'human').length);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** All rooms, by code. */
export class Rooms {
  private rooms = new Map<string, Room>();

  constructor(private maxRooms = 500, private events: RoomEvents = {}) {}

  /** Rooms with a game in progress. */
  get playing() {
    let n = 0;
    for (const r of this.rooms.values()) if (r.started) n++;
    return n;
  }

  get count() { return this.rooms.size; }

  create(host: Peer): Room | null {
    if (this.rooms.size >= this.maxRooms) return null;
    let code = '';
    do {
      const bytes = crypto.getRandomValues(new Uint8Array(5));
      code = Array.from(bytes, (b) => CODE_LETTERS[b % CODE_LETTERS.length]).join('');
    } while (this.rooms.has(code));
    const room = new Room(code, host, (r) => this.rooms.delete(r.code), this.events);
    this.rooms.set(code, room);
    return room;
  }

  get(code: string): Room | undefined {
    return this.rooms.get(code);
  }

  closeAll() {
    for (const r of this.rooms.values()) r.stop();
    this.rooms.clear();
  }
}
