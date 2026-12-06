import { ClientMessage, ErrorCode, MAX_SLOTS, OpenGame, ServerMessage, SlotInfo, TICK_HZ } from './protocol.js';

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
/** Seconds a player whose connection dropped has to rejoin before being surrendered. */
export const REJOIN_SECONDS = 60;
/** Commands kept for rejoining and repairing a game; a longer game can no longer be rejoined. */
const MAX_HISTORY_COMMANDS = 200_000;
/** Times a desynced game is rebuilt from its turns before giving up. */
const MAX_RESYNCS = 1;

const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** What a host may want to count or store. Only numbers: no names or addresses. */
export interface RoomEvents {
  /** A game started: how many players, and how many of them are people. */
  gameStarted?(players: number, humans: number): void;
  /** A started game ended (everyone left): minutes it ran, and how many people played it. */
  gameEnded?(minutes: number, humans: number): void;
}

interface Slot extends SlotInfo {
  peer: Peer | null;
  /** Humans: the private seat token for rejoining. */
  token?: string;
  /** Humans in a running game whose connection dropped: when (ms). 0 when connected. */
  awaySince?: number;
  /** A human who has left a running game for good: surrendered, no longer reports hashes. */
  gone?: boolean;
}

type Turn = [number, [number, Record<string, unknown>][]];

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
  listed = true;
  private tick = 0;
  private pending: [number, Record<string, unknown>][] = [];
  private sentThisTick = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private hashes = new Map<number, Map<number, number>>();
  private desynced = false;
  private resyncs = 0;
  /** Every turn that had commands, for rejoining and repairing. */
  private history: Turn[] = [];
  private historyCommands = 0;
  private historyFull = false;
  private startedAt = 0;

  constructor(code: string, host: Peer, private onEmpty: (room: Room) => void, private events: RoomEvents = {}, private isDraining: () => boolean = () => false, private rejoinSeconds = REJOIN_SECONDS) {
    this.code = code;
    this.host = host;
    this.addHuman(host);
  }

  get size() { return this.slots.length; }
  get turn() { return this.tick; }

  private addHuman(peer: Peer) {
    const i = this.slots.length;
    const token = randomToken();
    this.slots.push({ kind: 'human', name: peer.name, nation: '', color: this.freeColor(), team: i + 1, ready: false, peer, token });
    peer.room = this;
    peer.send({ t: 'seat', code: this.code, token });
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
      s.peer?.send({ t: 'room', code: this.code, you: i, host, slots, settings: this.settings, started: this.started, listed: this.listed });
    }
  }

  private broadcast(m: ServerMessage, except?: number) {
    for (const [i, s] of this.slots.entries()) if (!s.gone && i !== except) s.peer?.send(m);
  }

  /** A lobby still waiting for players, for the list of open games (null if not listed). */
  summary(): OpenGame | null {
    if (this.started || !this.listed || this.slots.length >= MAX_SLOTS) return null;
    const host = this.slots[this.slotOf(this.host)];
    return { code: this.code, host: host?.name ?? '', players: this.slots.length, max: MAX_SLOTS, mapType: this.settings.mapType, mapSize: this.settings.mapSize, startAge: this.settings.startAge };
  }

  join(peer: Peer): ErrorCode | null {
    if (this.started) return 'started';
    if (this.slots.length >= MAX_SLOTS) return 'full';
    this.addHuman(peer);
    this.broadcastRoom();
    return null;
  }

  /**
   * A player comes back to a running game with their seat token. They get
   * every turn after `from` (0: the whole game, after a page reload).
   */
  rejoin(peer: Peer, token: string, from: number): ErrorCode | null {
    const i = this.slots.findIndex((s) => s.kind === 'human' && s.token === token && !s.gone);
    if (i < 0 || !this.started || this.historyFull) return 'no-seat';
    const s = this.slots[i];
    const wasAway = !!s.awaySince || !s.peer;
    if (s.peer && s.peer !== peer) s.peer.room = null; // an old connection still open: the new one takes the seat
    s.peer = peer;
    s.awaySince = 0;
    peer.room = this;
    peer.name = s.name;
    this.sendResume(i, from, 'rejoin');
    if (wasAway) this.broadcast({ t: 'back', slot: i, name: s.name }, i);
    return null;
  }

  private sendResume(i: number, from: number, reason: 'rejoin' | 'resync') {
    const turns = this.history.filter(([t]) => t > from);
    this.slots[i].peer?.send({ t: 'resume', you: i, slots: this.info(), settings: this.settings, from, tick: this.tick, turns, reason });
  }

  /**
   * A player leaves. `intentional`: they chose to (in a running game they are
   * surrendered at once); otherwise their connection dropped (in a running
   * game they have REJOIN_SECONDS to come back).
   */
  leave(peer: Peer, intentional = true) {
    const i = this.slotOf(peer);
    peer.room = null;
    if (i < 0) return;
    const s = this.slots[i];
    if (this.started) {
      s.peer = null;
      if (intentional) this.surrender(i);
      else {
        s.awaySince = Date.now();
        this.broadcast({ t: 'away', slot: i, name: s.name }, i);
      }
      this.checkHashes();
    } else {
      this.slots.splice(i, 1);
    }
    this.closeIfEmpty(peer);
  }

  /** A human leaves the running game for good: a command like any other, so every machine applies it at the same tick. */
  private surrender(i: number) {
    const s = this.slots[i];
    s.gone = true;
    s.awaySince = 0;
    this.pending.push([i, { type: 'surrender' }]);
    this.broadcast({ t: 'left', slot: i, name: s.name }, i);
  }

  private closeIfEmpty(leaving?: Peer) {
    const connected = this.slots.filter((x) => x.kind === 'human' && x.peer);
    const away = this.slots.some((x) => x.kind === 'human' && !x.gone && x.awaySince);
    if (!connected.length && !away) {
      this.stop();
      this.onEmpty(this);
      return;
    }
    if (leaving === this.host && connected.length) this.host = connected[0].peer!;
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
      case 'listed':
        if (!isHost) return 'not-host';
        this.listed = m.listed;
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
        if (this.isDraining()) return 'unavailable';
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
    // Players away too long are surrendered.
    const now = Date.now();
    for (const [i, s] of this.slots.entries()) {
      if (s.kind === 'human' && !s.gone && s.awaySince && now - s.awaySince > this.rejoinSeconds * 1000) this.surrender(i);
    }
    const cmds = this.pending;
    this.pending = [];
    this.sentThisTick.clear();
    if (cmds.length && !this.historyFull) {
      this.history.push([this.tick, cmds]);
      this.historyCommands += cmds.length;
      if (this.historyCommands > MAX_HISTORY_COMMANDS) { this.historyFull = true; this.history = []; }
    }
    this.broadcast({ t: 'turn', tick: this.tick, cmds });
    if (!this.slots.some((s) => s.kind === 'human' && !s.gone)) {
      this.stop();
      this.onEmpty(this);
    }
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

  /**
   * When every connected human has reported a tick, compare their hashes. The
   * first time they differ, everyone rebuilds the game from its turns; if
   * that doesn't fix it, they are told.
   */
  private checkHashes() {
    if (this.desynced) return;
    const playing = this.slots.map((s, i) => [s, i] as const).filter(([s]) => s.kind === 'human' && !s.gone && s.peer).map(([, i]) => i);
    if (playing.length < 2) return;
    for (const [tick, at] of this.hashes) {
      if (!playing.every((i) => at.has(i))) continue;
      const values = new Set(playing.map((i) => at.get(i)));
      this.hashes.delete(tick);
      if (values.size > 1) {
        if (this.resyncs < MAX_RESYNCS && !this.historyFull) {
          this.resyncs++;
          this.hashes.clear();
          for (const i of playing) this.sendResume(i, 0, 'resync');
        } else {
          this.desynced = true;
          this.broadcast({ t: 'desync', tick });
        }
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
  /** Getting ready for a restart: no new games start, running ones carry on. */
  draining = false;

  constructor(private maxRooms = 500, private events: RoomEvents = {}, private rejoinSeconds = REJOIN_SECONDS) {}

  /** Rooms with a game in progress. */
  get playing() {
    let n = 0;
    for (const r of this.rooms.values()) if (r.started) n++;
    return n;
  }

  get count() { return this.rooms.size; }

  create(host: Peer, listed = true): Room | null {
    if (this.draining || this.rooms.size >= this.maxRooms) return null;
    let code = '';
    do {
      const bytes = crypto.getRandomValues(new Uint8Array(5));
      code = Array.from(bytes, (b) => CODE_LETTERS[b % CODE_LETTERS.length]).join('');
    } while (this.rooms.has(code));
    const room = new Room(code, host, (r) => this.rooms.delete(r.code), this.events, () => this.draining, this.rejoinSeconds);
    room.listed = listed;
    this.rooms.set(code, room);
    return room;
  }

  get(code: string): Room | undefined {
    return this.rooms.get(code);
  }

  /** Lobbies waiting for players, newest first (at most `max`). */
  open(max = 50): OpenGame[] {
    if (this.draining) return [];
    const out: OpenGame[] = [];
    for (const r of [...this.rooms.values()].reverse()) {
      const s = r.summary();
      if (s) out.push(s);
      if (out.length >= max) break;
    }
    return out;
  }

  closeAll() {
    for (const r of this.rooms.values()) r.stop();
    this.rooms.clear();
  }
}
