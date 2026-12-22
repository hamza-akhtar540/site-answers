#!/usr/bin/env bash
# Puts Site Answers online on an empty Ubuntu server. Run it again to update. Use: sudo ./deploy/setup.sh [domain]
# With no domain it uses <the server's address>.sslip.io, a free name that always points at that address.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || { echo "Run this with sudo" >&2; exit 1; }

command -v docker >/dev/null || { apt-get update -q && apt-get install -qy docker.io docker-compose-v2; }
systemctl enable --now docker

# Oracle's Ubuntu images refuse every port but SSH, below the cloud's own firewall.
for port in 80 443; do
  iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save; fi

# The first run chooses the address. A later run keeps it, because the lines owners pasted hold it.
if [ ! -f .env ]; then
  name=${1:-}
  if [ -z "$name" ]; then
    ip=$(curl -4fsS --max-time 10 https://api.ipify.org)
    [[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "This server's public address was not found. Give a domain instead." >&2; exit 1; }
    name="${ip//./-}.sslip.io"
  fi
  printf 'PUBLIC_URL=https://%s\nCLIENT_IP_HEADER=x-forwarded-for\n' "$name" > .env
fi
docker compose --profile web up -d --build --wait
. ./.env
for _ in $(seq 30); do
  if curl -fsS --max-time 5 "$PUBLIC_URL/healthz" 2>/dev/null; then echo; echo "Online at $PUBLIC_URL"; exit 0; fi
  sleep 3
done
echo "The service runs, but $PUBLIC_URL does not answer yet. Open ports 80 and 443 in the cloud's firewall, then look at: docker compose logs web" >&2
exit 1
