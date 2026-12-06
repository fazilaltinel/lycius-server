#!/usr/bin/env bash
# Install or update the official Lycius server with one command:
#   ./scripts/deploy.sh
# Reads deploy.env (copy deploy.env.example). On the server machine, over SSH, it
# installs Docker if needed, fetches this repository, writes the settings, starts
# or restarts the server and its HTTPS proxy, and checks the health endpoint.
# Running your own server? Follow "Host your own server" in README.md instead.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f deploy.env ] || { echo "Missing deploy.env: copy deploy.env.example and fill it in." >&2; exit 1; }
# shellcheck disable=SC1091
source deploy.env
: "${VPS:?Set VPS in deploy.env}" "${DOMAIN:?Set DOMAIN in deploy.env}" "${ACME_EMAIL:?Set ACME_EMAIL in deploy.env}" "${ALLOWED_ORIGINS:?Set ALLOWED_ORIGINS in deploy.env}"
DIR="${DIR:-/opt/lycius-server}"
REPO="${REPO:-https://github.com/fazilaltinel/lycius-server.git}"
BRANCH="${BRANCH:-main}"

echo "Deploying lycius-server ($BRANCH) to $VPS as https://$DOMAIN"
ssh "$VPS" DIR="$DIR" REPO="$REPO" BRANCH="$BRANCH" DOMAIN="$DOMAIN" ACME_EMAIL="$ACME_EMAIL" ALLOWED_ORIGINS="$ALLOWED_ORIGINS" bash -s <<'REMOTE'
set -euo pipefail
SUDO=""; [ "$(id -u)" -eq 0 ] || SUDO="sudo"
if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker..."
  curl -fsSL https://get.docker.com | $SUDO sh
fi
if [ -d "$DIR/.git" ]; then
  $SUDO git -C "$DIR" fetch --quiet origin "$BRANCH"
  $SUDO git -C "$DIR" checkout --quiet "$BRANCH"
  $SUDO git -C "$DIR" reset --quiet --hard "origin/$BRANCH"
else
  $SUDO git clone --quiet --branch "$BRANCH" "$REPO" "$DIR"
fi
printf 'DOMAIN=%s\nACME_EMAIL=%s\nALLOWED_ORIGINS=%s\n' "$DOMAIN" "$ACME_EMAIL" "$ALLOWED_ORIGINS" | $SUDO tee "$DIR/.env" >/dev/null
cd "$DIR"
$SUDO docker compose up -d --build --remove-orphans
$SUDO docker image prune -f >/dev/null
REMOTE

echo "Waiting for https://$DOMAIN/health ..."
for _ in $(seq 1 30); do
  if curl -fsS "https://$DOMAIN/health"; then echo; echo "Done: wss://$DOMAIN/ws is live."; exit 0; fi
  sleep 2
done
echo "The server did not answer at https://$DOMAIN/health. Check DNS and logs: ssh $VPS 'cd $DIR && docker compose logs --tail 50'" >&2
exit 1
