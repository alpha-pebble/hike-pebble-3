#!/usr/bin/env bash
# Puts the Hike Pebble 3 backend on a Debian/Ubuntu box: Node, a systemd service, and Caddy
# in front of it with automatic HTTPS. Safe to run again. As root, next to server.js and qr.js:
#
#   PUBLIC_HOST=hike.example.com bash setup.sh
#
# PUBLIC_HOST must already point at this machine, and ports 80 and 443 must be reachable.
# Settings live in hike.env, which is written once and never overwritten: edit it, then
# `systemctl restart hike`. PORT=8090 by default; set it on the first run if that is taken.
set -euo pipefail

: "${PUBLIC_HOST:?set PUBLIC_HOST to the name of your server, e.g. PUBLIC_HOST=hike.example.com}"
APP_DIR=$(cd "$(dirname "$0")" && pwd)
ENV_FILE=$APP_DIR/hike.env
export DEBIAN_FRONTEND=noninteractive
say() { printf '\n=== %s ===\n' "$*"; }

say "node"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg >/dev/null
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
fi
node --version
for f in server.js qr.js; do node --check "$APP_DIR/$f"; done

say "service"
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<ENV
PORT=${PORT:-8090}
DATA_DIR=$APP_DIR/data
PUBLIC_URL=https://$PUBLIC_HOST
SINGLE_USER=1
ENV
  chmod 600 "$ENV_FILE"
fi
PORT=$(sed -n 's/^PORT=//p' "$ENV_FILE")
cat > /etc/systemd/system/hike.service <<UNIT
[Unit]
Description=Hike Pebble 3 backend
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) $APP_DIR/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable hike
systemctl restart hike
sleep 1
curl -sS -m 5 -o /dev/null -w "local: HTTP %{http_code}\n" "http://127.0.0.1:$PORT/"

say "caddy"
if ! command -v caddy >/dev/null; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy >/dev/null
fi
# Add our site once and leave whatever else the box serves alone.
if ! grep -qF "$PUBLIC_HOST {" /etc/caddy/Caddyfile 2>/dev/null; then
  printf '\n%s {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$PUBLIC_HOST" "$PORT" >> /etc/caddy/Caddyfile
fi
caddy validate --config /etc/caddy/Caddyfile
systemctl enable caddy
systemctl reload-or-restart caddy

say "done"
echo "Open https://$PUBLIC_HOST/ - if it does not answer, check that ports 80 and 443 are open"
echo "in your provider's firewall too, not only on this machine."
