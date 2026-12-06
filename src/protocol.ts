/**
 * The messages the game and the server exchange over the WebSocket, as JSON.
 *
 * Every connection starts with a handshake: the game sends `hello` with the
 * protocol version it speaks, and the server answers `welcome` or refuses with
 * an `error` and closes. Raise PROTOCOL_VERSION whenever a message changes
 * shape, in both this repository and the game (fazilaltinel/lycius,
 * src/net/protocol.ts), so mismatched versions never play together.
 *
 * After the handshake:
 * - Lobby: a player creates a room (gets a short code) or joins one by code.
 *   The host chooses the settings and computer players; everyone picks their
 *   nation, colour and team and says they're ready; the host starts.
 * - Game (lockstep): the server ticks 10 times a second. Players send their
 *   commands as they give them; each tick the server sends everyone the same
 *   `turn`: the tick number and the commands received since the last one, in
 *   arrival order. Browsers step their simulation only on turns they have.
 *   Players report a state hash now and then; if they differ, everyone gets
 *   `desync`. A player who leaves is surrendered for everyone at the same tick.
 * - Seats: joining gives each person a private `seat` token. If their
 *   connection drops during a game they have a minute to `rejoin` with it;
 *   the server sends a `resume` with every turn they need, and the others see
 *   them `away` and then `back`. After that minute they are surrendered.
 * - Desyncs: the first time players' hashes differ, everyone is sent a
 *   `resume` from the first tick and rebuilds the game from the turns; if it
 *   happens again, `desync` tells them it could not be repaired.
 * - Open games: lobbies are listed (unless the host turns it off), and `list`
 *   returns the ones still waiting for players.
 *
 * The server never reads game commands or settings beyond checking their size
 * and shape: the game validates them, identically on every machine.
 */
export const PROTOCOL_VERSION = 2;

/** Simulation ticks per second (the game's TICK_HZ). */
export const TICK_HZ = 10;

export interface SlotInfo {
  kind: 'human' | 'ai';
  name: string;
  nation: string;
  color: number;
  team: number;
  /** Computer players only. */
  difficulty?: string;
  /** Humans: ready to start. Computer players are always ready. */
  ready: boolean;
}

/** Game → server. */
export type ClientMessage =
  | { t: 'hello'; protocol: number; game: string }
  | { t: 'create'; name: string; listed?: boolean }
  | { t: 'join'; code: string; name: string }
  | { t: 'rejoin'; code: string; token: string; from: number }
  | { t: 'leave' }
  | { t: 'list' }
  | { t: 'listed'; listed: boolean }
  | { t: 'slot'; nation?: string; color?: number; team?: number }
  | { t: 'ready'; ready: boolean }
  | { t: 'settings'; settings: Record<string, unknown> }
  | { t: 'addAi' }
  | { t: 'aiSlot'; index: number; nation?: string; color?: number; team?: number; difficulty?: string }
  | { t: 'removeSlot'; index: number }
  | { t: 'start' }
  | { t: 'cmd'; cmd: Record<string, unknown> }
  | { t: 'hash'; tick: number; hash: number }
  | { t: 'chat'; text: string };

/** Server → game. */
export type ServerMessage =
  | { t: 'welcome'; protocol: number; server: string; version: string }
  | { t: 'error'; code: ErrorCode; message: string }
  | { t: 'seat'; code: string; token: string }
  | { t: 'room'; code: string; you: number; host: number; slots: SlotInfo[]; settings: Record<string, unknown>; started: boolean; listed: boolean }
  | { t: 'games'; games: OpenGame[] }
  | { t: 'start'; you: number; slots: SlotInfo[]; settings: Record<string, unknown> }
  | { t: 'resume'; you: number; slots: SlotInfo[]; settings: Record<string, unknown>; from: number; tick: number; turns: [number, [number, Record<string, unknown>][]][]; reason: 'rejoin' | 'resync' }
  | { t: 'turn'; tick: number; cmds: [number, Record<string, unknown>][] }
  | { t: 'desync'; tick: number }
  | { t: 'away'; slot: number; name: string }
  | { t: 'back'; slot: number; name: string }
  | { t: 'left'; slot: number; name: string }
  | { t: 'chat'; from: string; text: string }
  | { t: 'closed'; reason: string };

/**
 * `unavailable`: the server can't take more players or games right now (at
 * capacity, or down for maintenance). The game tells the player online play is
 * not available at the moment. A host can send it and close at any time.
 */
export type ErrorCode = 'protocol' | 'bad-message' | 'handshake' | 'full' | 'no-room' | 'not-host' | 'not-ready' | 'started' | 'unavailable' | 'no-seat';

/** A lobby waiting for players, as shown in the list of open games. */
export interface OpenGame {
  code: string;
  host: string;
  players: number;
  max: number;
  /** The host's map choices, as given (the game checks them before showing). */
  mapType?: unknown;
  mapSize?: unknown;
  startAge?: unknown;
}

export const MAX_SLOTS = 4;
const MAX_JSON = 4096;

const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.trim().slice(0, max) : null);
const int = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : null;
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) && JSON.stringify(v).length <= MAX_JSON ? (v as Record<string, unknown>) : null;
/** Optional field: undefined when absent, null when present but invalid. */
const opt = <T>(v: unknown, check: (v: unknown) => T | null): T | undefined | null => (v === undefined ? undefined : check(v));

/** A display name: 1–20 characters, no control characters. */
export function cleanName(v: unknown): string | null {
  const s = str(v, 20)?.replace(/[\u0000-\u001f\u007f]/g, '');
  return s ? s : null;
}

/** Parse and check an incoming message; null when malformed. */
export function parseClient(raw: string): ClientMessage | null {
  if (raw.length > MAX_JSON + 256) return null;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  const o = obj(m);
  if (!o) return null;
  switch (o.t) {
    case 'hello': {
      const protocol = int(o.protocol, 0, 1e6), game = str(o.game, 64);
      return protocol !== null && game !== null ? { t: 'hello', protocol, game } : null;
    }
    case 'create': {
      const name = cleanName(o.name);
      if (!name || (o.listed !== undefined && typeof o.listed !== 'boolean')) return null;
      return { t: 'create', name, listed: o.listed as boolean | undefined };
    }
    case 'rejoin': {
      const code = str(o.code, 8)?.toUpperCase(), token = str(o.token, 64), from = int(o.from, 0, 1e9);
      return code && token && from !== null ? { t: 'rejoin', code, token, from } : null;
    }
    case 'list': return { t: 'list' };
    case 'listed': return typeof o.listed === 'boolean' ? { t: 'listed', listed: o.listed } : null;
    case 'join': {
      const name = cleanName(o.name), code = str(o.code, 8)?.toUpperCase();
      return name && code ? { t: 'join', code, name } : null;
    }
    case 'leave': return { t: 'leave' };
    case 'start': return { t: 'start' };
    case 'addAi': return { t: 'addAi' };
    case 'slot': {
      const nation = opt(o.nation, (v) => str(v, 32)), color = opt(o.color, (v) => int(v, 0, 15)), team = opt(o.team, (v) => int(v, 1, 8));
      if (nation === null || color === null || team === null) return null;
      return { t: 'slot', nation, color, team };
    }
    case 'aiSlot': {
      const index = int(o.index, 0, MAX_SLOTS - 1);
      const nation = opt(o.nation, (v) => str(v, 32)), color = opt(o.color, (v) => int(v, 0, 15)), team = opt(o.team, (v) => int(v, 1, 8));
      const difficulty = opt(o.difficulty, (v) => str(v, 16));
      if (index === null || nation === null || color === null || team === null || difficulty === null) return null;
      return { t: 'aiSlot', index, nation, color, team, difficulty };
    }
    case 'removeSlot': {
      const index = int(o.index, 0, MAX_SLOTS - 1);
      return index === null ? null : { t: 'removeSlot', index };
    }
    case 'ready': return typeof o.ready === 'boolean' ? { t: 'ready', ready: o.ready } : null;
    case 'settings': {
      const settings = obj(o.settings);
      return settings ? { t: 'settings', settings } : null;
    }
    case 'cmd': {
      const cmd = obj(o.cmd);
      return cmd && typeof cmd.type === 'string' ? { t: 'cmd', cmd } : null;
    }
    case 'hash': {
      const tick = int(o.tick, 0, 1e9), hash = int(o.hash, -(2 ** 31), 2 ** 32);
      return tick !== null && hash !== null ? { t: 'hash', tick, hash } : null;
    }
    case 'chat': {
      const text = str(o.text, 200)?.replace(/[\u0000-\u001f\u007f]/g, '');
      return text ? { t: 'chat', text } : null;
    }
  }
  return null;
}
