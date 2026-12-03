#!/usr/bin/env bash
# Runverse admin: running workspaces, the waiting line, bans and abuse flags.
#
#   ./scripts/rv-admin.sh status                    slots, waiting line, idle limit, free memory
#   ./scripts/rv-admin.sh list                      running workspaces: CPU, RAM, uptime, idle, IP, browser
#   ./scripts/rv-admin.sh queue                     who is waiting for a slot
#   ./scripts/rv-admin.sh owner <id>                who created a workspace (IP, browser id)
#   ./scripts/rv-admin.sh stop <id>                 stop a workspace (files are kept)
#   ./scripts/rv-admin.sh delete <id>               delete a workspace and everything it has
#   ./scripts/rv-admin.sh ban ip <ip|cidr> [hours] [reason]       e.g. ban ip 203.0.113.7 24 mining
#   ./scripts/rv-admin.sh ban browser <browser-id> [hours] [reason]
#   ./scripts/rv-admin.sh unban ip|browser <value>
#   ./scripts/rv-admin.sh bans                      active bans
#   ./scripts/rv-admin.sh flags                     latest abuse flags
# Add --json for JSON. Bans are stored in the database and checked on create, start and run; banning also
# stops the visitor's running workspaces. IPv6 visitors are counted per /64 (ban "2001:db8:1:2::/64").
#
# Talks to the API's admin endpoint inside its container (127.0.0.1:3002, not reachable from outside).
# Another stack: RV_COMPOSE="docker compose -p rvtest --env-file /path/.env" ./scripts/rv-admin.sh list
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE=${RV_COMPOSE:-docker compose}
json=""
args=()
for a in "$@"; do [ "$a" = "--json" ] && json="json=1" || args+=("$a"); done
set -- "${args[@]+"${args[@]}"}"

enc() { local s="$1" out="" c i; for ((i = 0; i < ${#s}; i++)); do c=${s:i:1}; case "$c" in [A-Za-z0-9._~-]) out+="$c" ;; *) out+=$(printf '%%%02X' "'$c") ;; esac; done; printf '%s' "$out"; }
call() { # call GET|POST path [query]
  local q="${3:-}"; [ -n "$json" ] && q="${q:+$q&}$json"
  local url="http://127.0.0.1:${ADMIN_PORT:-3002}$2${q:+?$q}"
  if [ "$1" = POST ]; then $COMPOSE exec -T api wget -qO- --post-data= "$url" || { echo "failed (see: $COMPOSE logs api)" >&2; exit 1; }
  else $COMPOSE exec -T api wget -qO- "$url" || { echo "failed (see: $COMPOSE logs api)" >&2; exit 1; }; fi
}
id_ok() { [[ "${1:-}" =~ ^[a-z0-9]{8}$ ]] || { echo "Give a workspace id (8 characters)." >&2; exit 1; }; }

case "${1:-}" in
  status|list|queue|bans|flags) call GET "/$1" ;;
  owner) id_ok "${2:-}"; call GET "/owner/$2" ;;
  stop|delete) id_ok "${2:-}"; call POST "/$1/$2" ;;
  ban)
    [[ "${2:-}" =~ ^(ip|browser)$ && -n "${3:-}" ]] || { echo "Usage: ban ip|browser <value> [hours] [reason]" >&2; exit 1; }
    q="value=$(enc "$3")"
    [ -n "${4:-}" ] && q="$q&hours=$(enc "$4")"
    [ -n "${5:-}" ] && q="$q&reason=$(enc "${*:5}")"
    call POST "/ban/$2" "$q" ;;
  unban)
    [[ "${2:-}" =~ ^(ip|browser)$ && -n "${3:-}" ]] || { echo "Usage: unban ip|browser <value>" >&2; exit 1; }
    call POST "/unban/$2" "value=$(enc "$3")" ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
