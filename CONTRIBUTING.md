# Contributing to the Lycius server

Thank you for helping! Bug reports, ideas, balance feedback and code are all welcome.

## Licensing of contributions

Lycius is licensed under the GNU AGPL-3.0 or later. **By sending a contribution, you agree that it is licensed under the same license.** You keep the copyright to your work, and there is nothing to sign.

Only contribute work you have the right to share.

## Reporting a bug

Open an issue with:
- what happened and what you expected;
- the server version (from `/health`) and which server you were playing on;
- the steps to see it again.

## Sending a change

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Fork the repository and make a branch.
3. Run the server (`npm run dev`), and for anything the game uses, try it with the game connected to your local server.
4. Run `npm run typecheck` and `npm test`. Both must pass. GitHub runs them again, with a build, on every push and pull request (`.github/workflows/checks.yml`).
5. Open a pull request that explains what changed and why. Add a screenshot for anything visible.

## The rules the code depends on

Read [AGENTS.md](AGENTS.md). It describes how the server is built and the rules every change must keep, the most important being that **the protocol must stay in step with the game** and that **no message from a client is trusted**. It's written for AI coding agents, but it's just as useful for people.

## Name and logo

Forks are welcome, but must use their own name and logo. See [TRADEMARKS.md](TRADEMARKS.md).
