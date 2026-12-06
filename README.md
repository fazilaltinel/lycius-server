# Lycius server

The multiplayer server for [Lycius](https://github.com/fazilaltinel/lycius), the free, open-source real-time strategy game you can play at [lycius.io](https://lycius.io).

The server is small. Each player's browser runs the game itself; the server only connects the players. It runs the lobbies and passes every player's orders to everyone in the same order (a "lockstep relay"), so one small machine can host many games.

> **Status:** in progress. Rooms, the lobby and the lockstep relay work and are tested with the game. Rejoining after a dropped connection and a list of open games come next.

## Run it on your computer

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/fazilaltinel/lycius-server.git
cd lycius-server
npm install
npm run dev
```

The server listens on http://localhost:8787. The game connects to `ws://localhost:8787/ws`.

- http://localhost:8787/health: is it up, and how many players and games are on it now.
- http://localhost:8787/stats: counts since the server started (connections, games started and ended, players, minutes played, peaks). Only numbers: the server keeps nothing about who played.

## Host your own server

You need a Linux machine with a public IP address and a domain name, for example `play.example.com`.

1. **Point the domain at the machine.** Add a DNS `A` record for the domain with the machine's IP address. If your DNS provider can proxy traffic, turn that off for this record.
2. **Install Docker** on the machine (see [docs.docker.com/engine/install](https://docs.docker.com/engine/install/)).
3. **Get the code and set it up:**
   ```bash
   git clone https://github.com/fazilaltinel/lycius-server.git
   cd lycius-server
   cp .env.example .env
   nano .env        # set DOMAIN, ACME_EMAIL and ALLOWED_ORIGINS
   ```
4. **Start it:**
   ```bash
   docker compose up -d --build
   ```
   This starts the server and [Caddy](https://caddyserver.com), which gets and renews a free HTTPS certificate for your domain automatically.
5. **Check it:** open `https://play.example.com/health`. Players connect to `wss://play.example.com/ws`.

To update later, run `git pull`, then `docker compose up -d --build` again.

A changed version must keep the protocol version in step with the game it serves (see `src/protocol.ts`). If you publish a changed version, use your own name and logo (see [TRADEMARKS.md](TRADEMARKS.md)).

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8787` | Port the server listens on |
| `ALLOWED_ORIGINS` | lycius.io and localhost | Game addresses allowed to connect, comma-separated |
| `MAX_CONNECTIONS` | `2000` | Most players connected at once |
| `HANDSHAKE_SECONDS` | `10` | Time a new connection has to introduce itself |

## Help make it better

Start with [CONTRIBUTING.md](CONTRIBUTING.md). If you use an AI coding agent, point it to [AGENTS.md](AGENTS.md).

## License

Free software under the [GNU AGPL-3.0 or later](LICENSE). If you run a changed version for other people, you must share its source code with them. The name "Lycius" and its logo are reserved for the official game ([TRADEMARKS.md](TRADEMARKS.md)).
