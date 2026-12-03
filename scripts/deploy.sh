#!/usr/bin/env bash
# Deploy a Runverse release on the server, from the production checkout.
#
#   ./scripts/deploy.sh            # the latest release
#   ./scripts/deploy.sh v1.2.0     # a given release
#
# The checkout stays on main (so a plain `git pull` keeps working): it is fast-forwarded and
# must then be exactly at the release tag. Rebuilds frontend and api only, checks
# /api/version, then prunes the Docker build cache. Volumes are never touched.
set -euo pipefail

cd "$(dirname "$0")/.."
MIN_FREE_GB=3

TAG=${1:-}
git fetch -q --tags origin
if [ -z "$TAG" ]; then
  TAG=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)
  [ -n "$TAG" ] || { echo "No release tag yet: cut one with ./scripts/release.sh first." >&2; exit 1; }
fi
[[ $TAG == v* ]] || TAG="v$TAG"
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || { echo "Error: no tag $TAG." >&2; exit 1; }
echo "Deploying $TAG"

# Stay on main and fast-forward; the release must be what main points at.
branch=$(git branch --show-current)
[ "$branch" = main ] || { echo "Error: the checkout is on '${branch:-a detached HEAD}', expected main." >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || {
  echo "Error: tracked files have local changes; commit or discard them first:" >&2
  git status --short --untracked-files=no >&2; exit 1; }
git merge -q --ff-only origin/main || { echo "Error: main can't fast-forward to origin/main." >&2; exit 1; }
HEAD_SHA=$(git rev-parse HEAD) TAG_SHA=$(git rev-parse "$TAG^{commit}")
if [ "$HEAD_SHA" != "$TAG_SHA" ]; then
  echo "Error: main ($(git rev-parse --short HEAD)) is not at $TAG ($(git rev-parse --short "$TAG^{commit}"))." >&2
  if git merge-base --is-ancestor "$TAG_SHA" "$HEAD_SHA"; then
    echo "main has commits after $TAG: cut a new release (./scripts/release.sh patch) and deploy that." >&2
  fi
  exit 1
fi

VERSION=$(tr -d '[:space:]' < VERSION)
[ "v$VERSION" = "$TAG" ] || { echo "Error: VERSION says $VERSION but the tag is $TAG." >&2; exit 1; }

# Enough room to build?
DOCKER_ROOT=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /)
free_kb=$(df -Pk "$DOCKER_ROOT" | awk 'NR == 2 { print $4 }')
free_gb=$((free_kb / 1024 / 1024))
if [ "$free_kb" -lt $((MIN_FREE_GB * 1024 * 1024)) ]; then
  echo "Error: only ${free_gb} GB free on $DOCKER_ROOT; a build needs at least ${MIN_FREE_GB} GB." >&2
  echo "Free some space (e.g. docker builder prune -f, docker image prune -f) and run this again." >&2
  exit 1
fi
echo "Disk: ${free_gb} GB free"

export RUNVERSE_VERSION=$VERSION
RUNVERSE_COMMIT=$(git rev-parse --short HEAD)
export RUNVERSE_COMMIT
docker compose up -d --build frontend api
docker builder prune -f >/dev/null && echo "Build cache pruned"

# Ask the running site which version it serves (port and bind address from .env).
env_get() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 | tr -d '"'"'" || true; }
PORT=$(env_get RUNVERSE_PORT); PORT=${PORT:-8085}
HOST=$(env_get RUNVERSE_BIND); HOST=${HOST:-127.0.0.1}
[ "$HOST" = 0.0.0.0 ] && HOST=127.0.0.1
URL="http://$HOST:$PORT/api/version"
echo "Waiting for $URL ..."
for _ in $(seq 1 30); do
  got=$(curl -fsS --max-time 3 "$URL" 2>/dev/null || true)
  if [[ $got == *"\"version\":\"$VERSION\""* ]]; then
    echo "Deployed: $got"
    exit 0
  fi
  sleep 2
done
echo "Error: $URL did not report $VERSION within 60 s (last answer: ${got:-none})." >&2
echo "Check the logs: docker compose logs --tail 50 api frontend" >&2
exit 1
