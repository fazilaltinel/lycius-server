/**
 * The server's building blocks, for embedding it in another WebSocket host:
 * create a Hub, and for each connection call `hub.connect(...)` and pass on its
 * messages and its close (see server.ts for the Node version).
 */
export { Hub, RESTARTING, UNAVAILABLE, type Connection, type ConnectionHandle, type HubOptions, type HubStats } from './hub.js';
export { REJOIN_SECONDS, Room, Rooms, type Peer, type RoomEvents } from './rooms.js';
export * from './protocol.js';
