#!/bin/bash
# Builds the project templates as tarballs in /out (one per template, dependencies included), so a new
# workspace is ready in seconds. Run by ./scripts/workspaces.sh templates, inside the workspace image,
# with /workspace as an empty scratch folder. Usage: rv-templates.sh [template ...]
set -euo pipefail
ALL=(laravel react vue svelte next express django flask fastapi php python node go blank)
WANT=("$@"); [ ${#WANT[@]} -eq 0 ] && WANT=("${ALL[@]}")
W=/workspace
cd "$W"

clean() { find "$W" -mindepth 1 -maxdepth 1 -exec rm -rf {} +; }
vite_server() { # let the dev server answer on the preview address
  local f; f=$(ls vite.config.* | head -1)
  sed -i 's/^\(\s*\)plugins: \[/\1server: { host: true, allowedHosts: true },\n\1plugins: [/' "$f"
  grep -q allowedHosts "$f" || { echo "could not patch $f"; exit 1; }
}
venv() { python3 -m venv .venv && .venv/bin/pip install -q --no-cache-dir "$@"; }

build() {
  case "$1" in
  laravel)
    composer create-project -q --no-progress --prefer-dist laravel/laravel .
    # A migrated SQLite database: sessions, cache and jobs live there, so a new project answers 200 at once.
    rm -f database/database.sqlite && touch database/database.sqlite
    php artisan migrate --force --no-interaction
    # Behind the preview proxy: build URLs from X-Forwarded-Host/Proto.
    sed -i 's#->withMiddleware(function (Middleware $middleware)\(: void\)\? {#&\n        $middleware->trustProxies(at: \x27*\x27);#' bootstrap/app.php
    grep -q trustProxies bootstrap/app.php
    ;;
  react|vue|svelte)
    npm create -y vite@latest . -- --template "$1" --no-interactive </dev/null
    vite_server
    npm install --no-audit --no-fund
    ;;
  next)
    # create-next-app wants a writable parent folder, so build in a subfolder and move it up.
    npx -y create-next-app@latest rv-next-tmp --ts --tailwind --eslint --app --no-src-dir --use-npm --import-alias '@/*' --yes </dev/null
    shopt -s dotglob && mv rv-next-tmp/* . && rmdir rv-next-tmp && shopt -u dotglob
    ;;
  express)
    npm init -y >/dev/null
    npm pkg set type=module scripts.dev="node --watch index.js" scripts.start="node index.js"
    npm install --no-audit --no-fund express
    cat > index.js <<'JS'
import express from 'express';

const app = express();
const port = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.send('<h1>Hello from Express</h1><p>Edit index.js: the server restarts by itself.</p>');
});

app.get('/api/hello', (req, res) => res.json({ message: 'Hello, world!' }));

app.listen(port, () => console.log(`Listening on http://localhost:${port}`));
JS
    ;;
  django)
    venv django
    .venv/bin/django-admin startproject mysite .
    cat >> mysite/settings.py <<'PY'

# Runverse: the preview is served through a proxy on its own address.
import os
ALLOWED_HOSTS = ['*']
CSRF_TRUSTED_ORIGINS = [o for o in os.environ.get('RUNVERSE_PREVIEW_ORIGINS', '').split(',') if o]
SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
PY
    ;;
  flask)
    venv flask
    cat > app.py <<'PY'
from flask import Flask

app = Flask(__name__)


@app.route("/")
def index():
    return "<h1>Hello from Flask</h1><p>Edit app.py: the server reloads by itself.</p>"
PY
    ;;
  fastapi)
    venv "fastapi[standard]"
    cat > main.py <<'PY'
from fastapi import FastAPI

app = FastAPI()


@app.get("/")
def read_root():
    return {"message": "Hello from FastAPI", "docs": "/docs"}
PY
    ;;
  php)
    cat > index.php <<'PHP'
<?php
$name = $_GET['name'] ?? 'world';
?>
<!doctype html>
<title>PHP</title>
<h1>Hello, <?= htmlspecialchars($name) ?>!</h1>
<p>PHP <?= PHP_VERSION ?>. Edit index.php and reload.</p>
PHP
    ;;
  python) printf 'name = input("Your name? ") or "world"\nprint(f"Hello, {name}!")\n' > main.py ;;
  node) printf 'console.log(`Hello from Node.js ${process.version}`);\n' > index.js && npm init -y >/dev/null ;;
  go)
    go mod init example.com/hello >/dev/null 2>&1
    printf 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("Hello from Go")\n}\n' > main.go
    ;;
  blank) printf '# My project\n\nOpen a terminal to get started.\n' > README.md ;;
  *) echo "unknown template $1"; exit 1 ;;
  esac
}

for t in "${WANT[@]}"; do
  echo "== $t"
  clean
  start=$(date +%s)
  build "$t"
  tar -czf "/out/$t.tar.gz.tmp" -C "$W" .
  mv "/out/$t.tar.gz.tmp" "/out/$t.tar.gz"
  echo "   $(du -sh "$W" | cut -f1) on disk, $(du -h "/out/$t.tar.gz" | cut -f1) packed, $(( $(date +%s) - start ))s"
done
clean
