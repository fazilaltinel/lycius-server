# Guide for AI agents

How AI coding agents (and human contributors) should work on the Lycius server. Read it fully before changing anything.

## What this is

The multiplayer server for Lycius, a browser real-time strategy game. The game lives in a separate repository, [fazilaltinel/lycius](https://github.com/fazilaltinel/lycius); read its `AGENTS.md` and `HANDOFF.md` for the game side.

The server is a **thin lockstep relay**:
- Each player's browser runs the deterministic game simulation.
- The server never runs the game. It manages connections and lobbies, collects each player's commands for every turn, and sends the same ordered bundle of commands to every player.
- Players report a hash of their game state now and then, so the server can spot a game that has drifted apart (a desync).

It is written in TypeScript for Node.js 22, with the `ws` WebSocket library and Vitest. Licensed AGPL-3.0 or later.

## Setup and checks

```bash
npm install
npm run dev          # http://localhost:8787 (WebSocket at /ws, health at /health)
npm run typecheck    # must pass
npm test             # must pass
npm run build        # compile to dist/
```

To try it with the game, run the game's dev server (`npm run dev` in the game repository, port 5174) and point its server address setting at `ws://localhost:8787/ws`.

## Rules

1. **The protocol is shared with the game.**
   - Messages are defined in `src/protocol.ts`, and the game has a matching copy.
   - Any change to a message's shape means raising `PROTOCOL_VERSION` here and in the game, in the same change.
   - The server refuses clients with another version and says why.
2. **Never trust the client.**
   - Validate every incoming message: types, lengths, ranges. Ignore or reject anything else.
   - Cap message sizes, rates and counts (connections, rooms, players per room).
   - A bad message must never crash the server or affect other games.
3. **The server stays thin.**
   - Don't add game rules or the simulation here. The order of commands is the only game state the server decides.
   - Keep each room's memory bounded.
4. **Fairness.** Every player in a room receives exactly the same commands in exactly the same order, each turn.
5. **Nothing personal in the repository.** Real server addresses, emails and keys go in `.env`, which is gitignored. Commit only `.env.example`.

## How to work on a feature

1. Read the code and the tests you'll touch.
2. Keep the change small.
3. Add or update tests in `tests/`. Start a real server on port 0 and talk to it with WebSocket clients, as `tests/handshake.test.ts` does.
4. Run `npm run typecheck` and `npm test`.
5. For anything the game uses, try it with the game running against your local server.
6. Report honestly what you checked and what you didn't.

## Code style

- **TypeScript, strict.** Avoid `any` outside tests.
- **Small modules with clear names.** A doc comment on everything exported.
- **Few dependencies.** Ask before adding one.
- **Log briefly,** without personal data: no IP addresses in normal logs.

## Structure

- `src/protocol.ts`: every message, and the checks on incoming ones.
- `src/rooms.ts`: rooms, the lobby and the lockstep turns. No ties to any runtime.
- `src/hub.ts`: what happens on each connection (handshake, rate limits, creating and joining rooms). No ties to any runtime either.
- `src/server.ts` and `src/main.ts`: the Node server that serves the hub over WebSockets.
- `src/index.ts`: the building blocks for anyone embedding the server in another host.

Keep `rooms.ts`, `hub.ts` and `protocol.ts` free of Node-only APIs: use web-standard ones such as `crypto.getRandomValues` and `setTimeout`.

## Deploying

Anyone can host the server: follow "Host your own server" in `README.md` (Docker Compose with Caddy for HTTPS). Don't deploy, or change a deployment, unless the maintainer asks.

## Git and pull requests

- Work on a branch named for the feature. Never commit directly to `main`.
- The maintainer reviews and merges. Don't merge, push to `main`, deploy or publish unless asked.
- Plain, descriptive commit messages.
- Never commit secrets, `.env` files, personal email addresses or machine-specific paths.

## Name and logo

Forks are welcome but must use their own name and logo. See [TRADEMARKS.md](TRADEMARKS.md) and the game's `BRAND.md`.
