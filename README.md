<div align="center">

<img src="landing/favicon.svg" alt="Runverse logo" width="96" height="96">

# Runverse

**Write. Run. That's it.**

A free, open-source code playground for languages and frameworks, that you can host yourself.<br>
24 languages, HTML, CSS & JS, and 11 frameworks from React to Laravel. No ads, no sign-up, no tracking.

[![Live demo](https://img.shields.io/badge/demo-runverse.kmerhosting.com-F2B630?style=flat-square)](https://runverse.kmerhosting.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE)
[![Docker Compose](https://img.shields.io/badge/docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](#self-host)
[![Node.js](https://img.shields.io/badge/node-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](api)
[![React](https://img.shields.io/badge/react-19-61DAFB?style=flat-square&logo=react&logoColor=black)](web)
[![Bun](https://img.shields.io/badge/built%20with-bun-000000?style=flat-square&logo=bun&logoColor=white)](web)

[Try it](https://runverse.kmerhosting.com/editor) | [Self-host](#self-host) | [Report a bug](https://github.com/toscani-tenekeu/runverse/issues/new)

<img src="docs/editor-dark.png" alt="The Runverse editor: file explorer, code, output and terminal" width="900">

</div>

---

## Features

- **24 languages**: C, C++, C#, Java, Python, JavaScript, TypeScript, Go, Rust, PHP, Kotlin, Swift, Ruby, Dart, Lua, Bash, R, Haskell, Scala, Elixir, Perl, Clojure, Zig and SQLite
- **HTML, CSS & JS** with a live preview and console, running safely in a sandboxed frame in the browser
- **11 frameworks**, each with a starter project you can grow (see [Frameworks](#frameworks)):
  - frontend, running in your browser: React, Vue, Svelte, Preact, Alpine.js and Tailwind CSS
  - backend, running in the sandbox: Laravel, Django, Flask, FastAPI and Express
- **Languages and frameworks side by side**: `/editor` lists both groups, and the picker in the editor groups them too
- **Files and folders** per project (`lib/utils.py`), with standard input and separate stdout, stderr and compiler output
- **Import and export**: import files (1 MB each at most), a folder (100 MB at most) or a whole workspace. Export gives a `.zip` that Import can read back. Zip, gzip and other compressed files are refused, and so are non-text files
- **Terminal**: type shell commands against your files. The panel can be collapsed, expanded or resized, and it needs Bash installed. In a backend framework project it runs that framework's tools, like `php artisan route:list` or `python manage.py check`
- **A familiar, roomy layout**: like VS Code, with an activity bar, a file explorer on the left (right-click for actions), tabs and breadcrumbs above the code, the terminal underneath and the output on the right. Every panel can be resized or hidden, and sizes are remembered. Focus mode hides everything but the code. Font size and line wrapping are in Settings
- **Keyboard shortcuts**: `Ctrl+Enter` run, `Ctrl+P` go to a file or run a command, `Ctrl+B` files, `Ctrl+\` output, `Ctrl+.` focus mode, `` Ctrl+` `` terminal, `Ctrl+,` settings (`Cmd` on a Mac)
- **Share links** that expire after 1 hour, 1, 7, 15, 20 or 30 days, your choice
- **Resizable panes**, and light and dark editor themes
- **Safe by default**: every run is sandboxed by [Piston](https://github.com/engineer-man/piston) with no network, plus time, memory and process limits and per-IP rate limits
- **Works on phones and tablets**
- **One command to host**: a single Docker Compose file, and it works offline once languages are installed

## Frameworks

<img src="docs/start.png" alt="The start page: languages and frameworks" width="900">

Pick a framework on the start page (`/editor`) or in the editor's picker and you get a small working project: a page, a form and, for backend frameworks, a JSON route. Edit it, add files and folders, share it or export it like any other workspace.

### Frontend: React, Vue, Svelte, Preact, Alpine.js, Tailwind CSS

These run in your browser, in the same sandboxed preview as HTML, CSS & JS, and update as you type.

<img src="docs/frameworks-dark.png" alt="A Vue project with its live preview" width="900">

- Projects use the layout you know from Vite: an `index.html` that loads `/src/main.jsx` (or `main.js`) with `<script type="module">`.
- `.jsx`, `.tsx` and `.ts` files, Vue single-file components (`.vue`, with `<script setup>` and scoped styles) and Svelte 5 components (`.svelte`) are compiled in the browser. `import './App.css'` adds a stylesheet.
- Projects can import `react`, `react-dom`, `vue`, `svelte`, `preact`, `alpinejs` and `@tailwindcss/browser`. Runverse serves these itself (`web/vendor/`), so nothing comes from a CDN. Other libraries can still be added to `index.html` with a `<script>` tag from a CDN.

### Backend: Laravel, Django, Flask, FastAPI, Express

These run on the server, in Piston's sandbox, with no network.

<img src="docs/backend.png" alt="An Express project with the preview's address bar and request log" width="900">

- The preview has an address bar. Each page you open, each form you send and each `fetch()` the page makes to the app is one run of your app: Runverse starts it, hands it the request and shows the response. Redirects are followed and cookies are kept between requests, so sessions and CSRF tokens work.
- Nothing stays running between requests: a database or a file written during a request is gone by the next one. Django projects get a fresh in-memory database with their tables created on each request.
- Laravel projects only hold the files you change: the rest of the Laravel skeleton (`config/`, `bootstrap/`, `vendor/`…) comes with the framework. Add a file with the same path to override one, for example `config/app.php`.
- Static files (`public/`, `static/`, `<app>/static/`) are inlined into the page from your workspace.
- What the app prints, and its errors, show in the console under the preview, with one line per request.
- Each framework is a Piston package built by `piston-packages/<id>.sh` with its own runtime: Python 3.12 for Django, Flask and FastAPI, a static PHP 8.4 for Laravel, Node.js 22 for Express.

## Self-host

You need Docker with Compose v2.

```bash
git clone https://github.com/toscani-tenekeu/runverse.git
cd runverse && docker compose up -d
./scripts/languages.sh python cpp java bash   # or: ./scripts/languages.sh all
./scripts/languages.sh laravel django           # backend frameworks, or: ./scripts/languages.sh frameworks
```

Runverse is then live at **http://localhost:8085**, and it asks you to sign in. An admin username and a random password are generated the first time it starts and printed in the log:

```bash
docker compose logs api     # shows "Username: admin" and "Password: …" once
```

A self-hosted install is just the editor (the landing page isn't included), so `/` opens the editor directly.

- `./scripts/languages.sh` with no arguments lists the language and framework ids. Installing `all` downloads about 10–15 GB, plus about 1 GB for the five backend frameworks.
- Frontend frameworks (React, Vue, Svelte, Preact, Alpine.js, Tailwind CSS) run in the browser and need nothing installed. Their libraries are served by Runverse itself, so they work offline.
- C#, Java, Go and JavaScript use current toolchains built by `piston-packages/` (.NET 8, Java 21, the latest Go, Node.js 22), and C/C++ compile as C17/C++20, so modern code (records, generics, concepts…) runs as it does locally. Swift is still 5.3 because newer Swift needs a newer base system than the Piston image.
- The terminal runs on the Bash language, so install it (`./scripts/languages.sh bash`) if you want the terminal.
- `./scripts/smoke.sh` runs hello-world in every installed language, and the home page of every installed backend framework, to check your install.

### Sign-in

Sign-in is **on** by default, so nobody who finds your server can run code on it. You can change it at any time without a restart:

```bash
./scripts/auth.sh status   # is sign-in on or off?
./scripts/auth.sh on       # switch on: a new admin password is generated and shown
./scripts/auth.sh off      # switch off: the editor is open to anyone who can reach it
./scripts/auth.sh reset    # lost the password? generate and show a new one
```

The password is stored hashed, so it is shown only when it is generated: at the first start, on `on` and on `reset`. Resetting signs everyone out. Turn sign-in off only on a private network or behind your own access control. While it is on, share links also need a sign-in.

### Configuration

Copy `.env.example` to `.env` and change what you need:

| Variable | Default | Description |
|---|---|---|
| `RUNVERSE_PORT` | `8085` | Port the site is published on |
| `RUNVERSE_BIND` | `0.0.0.0` | Set to `127.0.0.1` behind a reverse proxy |
| `RUNVERSE_AUTH` | `true` | Starting state of sign-in, read only the first time Runverse runs. Afterwards use `./scripts/auth.sh` |
| `RUNVERSE_HOSTS` | (empty) | Host names the site answers on, like `runverse.example.com`. Any other name gets a plain 404. Set it when a wildcard DNS name points at Runverse (for workspace previews) |
| `RUNVERSE_LANDING` | `false` | Set to `true` to also serve the landing page at `/` (rebuild with `docker compose up -d --build`) |
| `RUN_TIMEOUT_MS` | `3000` | Time limit for each run |
| `MEMORY_LIMIT_BYTES` | `536870912` | Memory limit for each run (512 MB) |
| `PISTON_MEMORY` | `3g` | Memory cap for the whole code runner |
| `PISTON_CPUS` | `2` | CPU cap for the whole code runner |
| `MAX_CONCURRENT_RUNS` | `4` | Runs executed at once; the rest wait in a queue |
| `MAX_WORKSPACE_MB` | `100` | Biggest workspace (all files together) a run or share link can carry. Lower it on a public server |
| `RUNS_PER_MINUTE` | `30` | Runs allowed per visitor IP |
| `SHARES_PER_HOUR` | `20` | Share links allowed per visitor IP |

### Update

```bash
git pull && docker compose up -d --build
```

Installed languages and share links live in Docker volumes, so they survive updates. Piston is built from `piston/Dockerfile` (it only raises the request size limit), so the first update restarts the code runner.

## Architecture

```
browser ──▶ frontend (nginx) ──▶ /           redirects to the editor (landing page if enabled)
                             ├─▶ /editor/*   React app (builds frontend framework projects itself)
                             ├─▶ /app/vendor React, Vue, Svelte… served to the preview
                             └─▶ /api/*  ──▶ api (Node + Fastify) ──▶ piston (sandbox: languages and backend frameworks)
                                                   └─ SQLite (share links)
```

| Path | What |
|---|---|
| [`landing/`](landing) | The landing page, plain HTML, CSS and JS. Only served when `RUNVERSE_LANDING=true` |
| [`web/`](web) | The editor: React 19, TanStack Router and Query, CodeMirror 6, built with Bun and Vite |
| [`api/`](api) | Fastify on Node 24: runs code and terminal commands through Piston, stores share links, handles sign-in, rate limits |
| [`piston/`](piston) | Piston's image with a larger request size limit |
| [`docker-compose.yml`](docker-compose.yml) | The `frontend`, `api` and `piston` services |

Language metadata (names, starter code, Piston packages) lives in [`api/src/languages.ts`](api/src/languages.ts), and the frameworks' starter projects in [`api/src/frameworks.ts`](api/src/frameworks.ts). Backend frameworks answer requests through the harnesses in [`api/src/harness.ts`](api/src/harness.ts); frontend projects are built by [`web/src/bundler.ts`](web/src/bundler.ts).

## Development

```bash
docker compose up -d                   # Piston + API (+ frontend)
cd web && bun install && bun run dev   # the Vite dev server proxies /api to localhost:8085 (or $API_URL)
```

## Releases

The version lives in [`VERSION`](VERSION) (semver); the release script keeps `api/package.json` and `web/package.json` in step with it.

```bash
./scripts/release.sh patch --dry-run   # show the next version and its changelog section, change nothing
./scripts/release.sh patch             # or minor, major, or an exact X.Y.Z
```

From a clean, up-to-date `main`, it bumps the version, adds a `CHANGELOG.md` section built from the pull requests merged since the last tag, commits `Release X.Y.Z`, tags `vX.Y.Z`, pushes, and creates the GitHub release with that section as notes (needs `gh`).

To deploy, on the server, in the checkout Docker Compose runs from:

```bash
./scripts/deploy.sh          # the latest release (or ./scripts/deploy.sh v1.2.0)
```

It fast-forwards `main`, stops unless `main` is exactly at the release tag, stops if less than 3 GB of disk is free, rebuilds `frontend` and `api` with the version baked in, prunes the build cache, and checks the running version. Volumes are never touched.

The running version is at `GET /api/version` (`{"version":"1.0.0","commit":"abc1234"}`, open even with sign-in on) and at the bottom of the editor's Settings.

## Hosting

runverse.kmerhosting.com runs on host77 from `/opt/runverse` (a checkout of `main`, with `.env` next to it: `RUNVERSE_BIND=127.0.0.1`, `RUNVERSE_PORT=8095`). Nothing on the host proxies it: a Cloudflare Tunnel (`cloudflared`, a systemd service installed with `cloudflared service install <token>`) sends `runverse.kmerhosting.com` to `http://127.0.0.1:8095`, and Cloudflare terminates TLS. The stack does not use or touch the host's nginx or anything else on that machine.

To deploy a release there:

```bash
ssh host77
cd /opt/runverse && ./scripts/deploy.sh          # or ./scripts/deploy.sh v1.2.0
./scripts/languages.sh all                       # only for a new install or new languages/frameworks
```

Logs: `docker compose logs --tail 50 api frontend` in `/opt/runverse`, and `journalctl -u cloudflared` for the tunnel.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](https://github.com/toscani-tenekeu/runverse/blob/main/CONTRIBUTING.md) to get started, and report vulnerabilities privately as described in [SECURITY.md](https://github.com/toscani-tenekeu/runverse/blob/main/SECURITY.md).

## License

[MIT](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE)
