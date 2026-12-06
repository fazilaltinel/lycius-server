/** Server settings, read from environment variables (see .env.example). */
export interface Config {
  /** TCP port the server listens on. */
  port: number;
  /** Web pages allowed to connect (the game's address). Empty: any origin. */
  allowedOrigins: string[];
  /** Most simultaneous connections. */
  maxConnections: number;
  /** Seconds a new connection has to say hello. */
  handshakeSeconds: number;
  /** Most rooms (lobbies and games) at once. */
  maxRooms: number;
  /** Seconds a player whose connection dropped may take to rejoin a game. */
  rejoinSeconds: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 8787),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? 'https://lycius.io,https://www.lycius.io,http://localhost:5174')
      .split(',').map((s) => s.trim()).filter(Boolean),
    maxConnections: Number(env.MAX_CONNECTIONS ?? 2000),
    handshakeSeconds: Number(env.HANDSHAKE_SECONDS ?? 10),
    maxRooms: Number(env.MAX_ROOMS ?? 500),
    rejoinSeconds: Number(env.REJOIN_SECONDS ?? 60),
  };
}
