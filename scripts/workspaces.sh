#!/usr/bin/env bash
# Project workspaces: build the images and the project templates.
#
#   ./scripts/workspaces.sh build              both images, then every template
#   ./scripts/workspaces.sh images             runverse-workspace (toolchains) + runverse-ws-helper (quotas)
#   ./scripts/workspaces.sh templates [ids]    template tarballs (laravel react vue svelte next express
#                                              django flask fastapi php python node go blank)
#   ./scripts/workspaces.sh status             running workspaces and disk use
#
# First, once per host, as root: ./scripts/workspaces-host.sh (gVisor, XFS quota storage, firewall).
# Then in .env:
#   COMPOSE_FILE=docker-compose.yml:docker-compose.workspaces.yml
#   WORKSPACES=true
#   WS_HOST_ROOT=/var/lib/runverse-ws          storage from workspaces-host.sh
#   WS_PREVIEW_URL=https://rv-{id}-{port}.example.com   needs a wildcard DNS name (*.example.com) pointing at Runverse
#   RUNVERSE_HOSTS=runverse.example.com        so other names under that wildcard get a plain 404
#   WS_APP_ORIGIN=https://runverse.example.com the only page allowed to frame a preview
#   DOCKER_GID=<gid of /var/run/docker.sock>   printed by workspaces-host.sh
# Optional: WS_INSTANCE (default runverse), WS_MAX_RUNNING (12), WS_MEMORY_MB (2048), WS_CPUS (1),
#   WS_DISK_MB (3072), WS_IDLE_MINUTES (30), WS_RUNTIME (runsc).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && . ./.env && set +a
WS_HOST_ROOT=${WS_HOST_ROOT:-/var/lib/runverse-ws}

images() {
  docker build -f docker/workspace/Dockerfile -t runverse-workspace:latest .
  docker build -f docker/workspace/helper.Dockerfile -t runverse-ws-helper:latest docker/workspace
  docker image ls runverse-workspace:latest
}

templates() {
  # Trusted build (our own scripts, official registries), so the normal runtime; dependencies included.
  # The template recipes come from this checkout, so a change to them needs no image rebuild.
  install -d -o 1000 -g 1000 "$WS_HOST_ROOT/templates"
  docker run --rm -u 1000:1000 \
    --tmpfs /workspace:rw,exec,size=6g,uid=1000,gid=1000 --tmpfs /home/rv:rw,exec,size=3g,uid=1000,gid=1000 \
    -v "$PWD/docker/workspace/rootfs/usr/local/lib/rv-templates.sh:/usr/local/lib/rv-templates.sh:ro" \
    -v "$WS_HOST_ROOT/templates:/out" runverse-workspace:latest bash /usr/local/lib/rv-templates.sh "$@"
  ls -lh "$WS_HOST_ROOT/templates"
}

status() {
  docker ps --filter label=runverse.ws.role=workspace --format 'table {{.Names}}\t{{.Status}}\t{{.Label "runverse.ws.instance"}}'
  df -h "$WS_HOST_ROOT" | tail -1
}

case "${1:-}" in
  build) images; templates ;;
  images) images ;;
  templates) shift; templates "$@" ;;
  status) status ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
