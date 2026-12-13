#!/usr/bin/env bash
# Cut a Runverse release: bump VERSION (and server/Cargo.toml, web/package.json), add a CHANGELOG.md
# section from the pull requests merged since the last tag, commit, tag vX.Y.Z, push,
# and create the GitHub release with that section as its notes.
#
#   ./scripts/release.sh patch|minor|major|X.Y.Z [--dry-run]
#
# Before the first release (no v* tag yet), patch/minor/major release VERSION as it is.
# --dry-run prints what would happen and changes nothing.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO=toscani-tenekeu/runverse
TRAILER='Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'

BUMP='' DRY=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=true ;;
    major|minor|patch) BUMP=$arg ;;
    [0-9]*.[0-9]*.[0-9]*) BUMP=$arg ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$BUMP" ] || { echo "Usage: $0 patch|minor|major|X.Y.Z [--dry-run]" >&2; exit 2; }

fail() {
  if $DRY; then echo "  ! $1 (a real release would stop here)"; else echo "Error: $1" >&2; exit 1; fi
}

# 1. Checks: on main, clean, up to date with origin.
echo "Checking the repository..."
git fetch -q --tags origin
branch=$(git branch --show-current)
[ "$branch" = main ] || fail "on branch '${branch:-detached}', not main"
[ -z "$(git status --porcelain)" ] || fail "the working tree has uncommitted changes"
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "HEAD is not origin/main (pull or push first)"

# 2. Next version.
CURRENT=$(tr -d '[:space:]' < VERSION)
[[ $CURRENT =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || { echo "VERSION is not X.Y.Z: '$CURRENT'" >&2; exit 1; }
MA=${BASH_REMATCH[1]} MI=${BASH_REMATCH[2]} PA=${BASH_REMATCH[3]}
LAST_TAG=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)
if [[ $BUMP =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  NEXT=$BUMP
elif [ -z "$LAST_TAG" ]; then
  NEXT=$CURRENT # first release: VERSION as it stands
else
  case "$BUMP" in
    major) NEXT="$((MA + 1)).0.0" ;;
    minor) NEXT="$MA.$((MI + 1)).0" ;;
    patch) NEXT="$MA.$MI.$((PA + 1))" ;;
  esac
fi
TAG="v$NEXT"
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && { echo "Error: tag $TAG already exists" >&2; exit 1; }
if [ -z "$LAST_TAG" ]; then echo "Version: $NEXT (first release)"; else echo "Version: $CURRENT -> $NEXT (last release: $LAST_TAG)"; fi

# 3. Release notes from the squash-merged pull requests: subjects ending in "(#N)".
RANGE=${LAST_TAG:+$LAST_TAG..}HEAD
added='' fixed='' docs='' changed=''
while IFS= read -r subject; do
  [[ $subject =~ \(#[0-9]+\)$ ]] || continue
  title=$subject
  # Drop a conventional prefix ("feat(web): ") and capitalise what is left.
  [[ $subject =~ ^([a-z]+)(\([^\)]*\))?!?:\ (.*)$ ]] && title=${BASH_REMATCH[3]}
  title="$(tr '[:lower:]' '[:upper:]' <<< "${title:0:1}")${title:1}"
  title=$(sed -E 's/\(#([0-9]+)\)$/([#\1](https:\/\/github.com\/'"${REPO//\//\\/}"'\/pull\/\1))/' <<< "$title")
  case "$subject" in
    feat*|Add*|add*) added+="- $title"$'\n' ;;
    fix*|Fix*) fixed+="- $title"$'\n' ;;
    docs*|Docs*) docs+="- $title"$'\n' ;;
    *) changed+="- $title"$'\n' ;;
  esac
done < <(git log --no-merges --format=%s "$RANGE")

NOTES=$(mktemp)
trap 'rm -f "$NOTES"' EXIT
{
  [ -n "$added" ] && printf '### Added\n%s\n' "$added"
  [ -n "$changed" ] && printf '### Changed\n%s\n' "$changed"
  [ -n "$fixed" ] && printf '### Fixed\n%s\n' "$fixed"
  [ -n "$docs" ] && printf '### Docs\n%s\n' "$docs"
  true
} > "$NOTES"
[ -s "$NOTES" ] || printf 'Maintenance release.\n\n' > "$NOTES"
SECTION="## $NEXT ($(date +%F))"

echo
echo "---- CHANGELOG.md section ----"
echo "$SECTION"
echo
cat "$NOTES"
echo "------------------------------"

if $DRY; then
  cat <<EOF
Dry run: nothing was changed. A real run would:
  - write $NEXT to VERSION, server/Cargo.toml, server/Cargo.lock and web/package.json
  - add the section above to CHANGELOG.md
  - commit "Release $NEXT" and tag $TAG
  - git push origin main $TAG
  - gh release create $TAG -R $REPO --title "Runverse $NEXT" --notes-file <section>
EOF
  exit 0
fi

# 4. Bump, changelog, commit, tag, push, GitHub release.
echo "$NEXT" > VERSION
for f in web/package.json; do
  sed -i -E "0,/\"version\": *\"[^\"]*\"/s//\"version\": \"$NEXT\"/" "$f"
  grep -q "\"version\": \"$NEXT\"" "$f" || { echo "Error: no version field in $f" >&2; exit 1; }
done
# The server crate: its own version line, and its entry in Cargo.lock.
sed -i -E "0,/^version = \"[^\"]*\"/s//version = \"$NEXT\"/" server/Cargo.toml
grep -q "^version = \"$NEXT\"" server/Cargo.toml || { echo "Error: no version field in server/Cargo.toml" >&2; exit 1; }
sed -i -E "/^name = \"runverse-server\"$/{n;s/^version = \"[^\"]*\"/version = \"$NEXT\"/}" server/Cargo.lock
grep -A1 '^name = "runverse-server"$' server/Cargo.lock | grep -q "^version = \"$NEXT\"" || { echo "Error: no runverse-server entry in server/Cargo.lock" >&2; exit 1; }
# New section goes above the first existing "## " heading.
awk -v head="$SECTION" -v notes="$NOTES" '
  !done && /^## / { print head; print ""; while ((getline l < notes) > 0) print l; done = 1 }
  { print }
  END { if (!done) { print ""; print head; print ""; while ((getline l < notes) > 0) print l } }
' CHANGELOG.md > CHANGELOG.md.new && mv CHANGELOG.md.new CHANGELOG.md

git add VERSION server/Cargo.toml server/Cargo.lock web/package.json CHANGELOG.md
git commit -q -m "Release $NEXT" -m "$TRAILER"
git tag -a "$TAG" -m "Runverse $NEXT"
git push -q origin main "$TAG"
gh release create "$TAG" -R "$REPO" --title "Runverse $NEXT" --notes-file "$NOTES"
echo "Released $TAG. Deploy it on the server with: ./scripts/deploy.sh $TAG"
