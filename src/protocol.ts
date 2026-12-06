/**
 * The messages the game and the server exchange over the WebSocket, as JSON.
 *
 * Every connection starts with a handshake: the game sends `hello` with the
 * protocol version it speaks, and the server answers `welcome` or refuses with
 * an `error` and closes. Raise PROTOCOL_VERSION whenever a message changes
 * shape, in both this repository and the game (fazilaltinel/lycius,
 * src/net/), so mismatched versions never play together.
 *
 * Lobby and lockstep messages are added in milestone 12.
 */
export const PROTOCOL_VERSION = 1;

/** Game → server. */
export type ClientMessage =
  | { t: 'hello'; protocol: number; game: string };

/** Server → game. */
export type ServerMessage =
  | { t: 'welcome'; protocol: number; server: string; version: string }
  | { t: 'error'; code: ErrorCode; message: string };

export type ErrorCode = 'protocol' | 'bad-message' | 'handshake' | 'full';

/** Parse an incoming message; null when it is not valid JSON with a known `t`. */
export function parseClient(raw: string): ClientMessage | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  if (o.t === 'hello' && typeof o.protocol === 'number' && typeof o.game === 'string') {
    return { t: 'hello', protocol: o.protocol, game: o.game.slice(0, 64) };
  }
  return null;
}
