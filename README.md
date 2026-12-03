<div align="center">

<img src="landing/favicon.svg" alt="Runverse logo" width="96" height="96">

# Runverse

**Write. Run. That's it.**

A free, open-source code editor in your browser, that you can host yourself.<br>
Run a quick program in one of 24 languages, or start a real Laravel, React or Django project with a terminal, a database and a live preview.

[![Live demo](https://img.shields.io/badge/demo-runverse.kmerhosting.com-F2B630?style=flat-square)](https://runverse.kmerhosting.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE)
[![Docker Compose](https://img.shields.io/badge/docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](#self-host)
[![Node.js](https://img.shields.io/badge/node-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](api)
[![React](https://img.shields.io/badge/react-19-61DAFB?style=flat-square&logo=react&logoColor=black)](web)
[![Bun](https://img.shields.io/badge/built%20with-bun-000000?style=flat-square&logo=bun&logoColor=white)](web)

[Try it](https://runverse.kmerhosting.com/editor) | [Self-host](#self-host) | [Report a bug](https://github.com/toscani-tenekeu/runverse/issues/new)

<img src="docs/images/laravel-project.webp" alt="A Laravel project in Runverse: file tree, routes/web.php, the terminal running php artisan serve, and the welcome page in the preview" width="900">

</div>

---

## What you can do

Open [/editor](https://runverse.kmerhosting.com/editor) and pick what to build. There are two kinds of work:

- **Snippets**: a program in one of 24 languages, with its input and output. Runs in a few hundred milliseconds in a [Piston](https://github.com/engineer-man/piston) sandbox.
- **Projects**: a real app (Laravel, React, Next.js, Django and more) in its own container, with a shell, a dev server and databases.

<img src="docs/images/start-page.webp" alt="The start page: project templates on top, languages below" width="900">

## Snippets

<img src="docs/images/snippet-editor.webp" alt="A Python program in the editor, with its input and output on the right" width="900">

- **24 languages**: C, C++, C#, Java, Python, JavaScript, TypeScript, Go, Rust, PHP, Kotlin, Swift, Ruby, Dart, Lua, Bash, R, Haskell, Scala, Elixir, Perl, Clojure, Zig and SQLite. Plus HTML, CSS and JS with a live preview in the browser.
- **Write, press `Ctrl+Enter`, read the output.** Standard input goes in the box on the right; stdout, stderr and compiler output are kept apart.
- **Files and folders**: a snippet can have several files (`lib/utils.py`). Import files, a folder or a `.zip` export, and export the whole thing as a `.zip`.
- **A terminal** for shell commands against your files (it needs the Bash language installed).
- **Share links** that expire after 1 hour, 1, 7, 15, 20 or 30 days.
- **Quick framework starters**: React, Vue, Svelte, Preact, Alpine.js and Tailwind CSS build right in the browser. Laravel, Django, Flask, FastAPI and Express answer each preview request with one sandboxed run. For anything bigger, use a project.
- **Safe by default**: every run has no network, a time limit, a memory limit and a process limit, and each visitor IP has a rate limit.

## Projects

Each project gets its own container, started in a [gVisor](https://gvisor.dev) sandbox, with every file of the project and a real terminal.

| Group | Templates | What Run starts |
|---|---|---|
| PHP | Laravel (with SQLite), plain PHP | `php artisan serve`, `php -S` |
| JavaScript | React, Vue, Svelte (Vite), Next.js, Express, plain Node.js | `npm run dev`, `node index.js` |
| Python | Django, Flask, FastAPI, plain Python | `python manage.py runserver`, `flask run`, `fastapi dev` |
| Other | Go module, empty project | `go run .` |

A typical first minute: create a Laravel project, type `php artisan migrate` in the terminal, press Run, and the welcome page opens next to your code.

- **The terminal** has composer, npm, pnpm, bun, pip, go, git and the database clients (`mariadb`, `psql`, `mongosh`, `redis-cli`, `sqlite3`). Open as many tabs as you need.
- **The preview** shows your dev server on its own address (`rv-<id>-<port>.kmerhosting.com` on the public site), so Vite hot reload, cookies and redirects work as they do locally. A menu lists every port the project listens on, and the page can open in a new tab.
- **Projects are kept** for 1, 7, 15 or 30 days. After 30 minutes without use a project stops; its files stay, and it starts again when you open it.
- **Share a project** with its link. Others see the code read-only and can make their own copy to run. Download the project as a `.zip` at any time.
- **Limits per project**: 1 CPU, 1.5 GB of memory and 3 GB of disk by default.

<img src="docs/images/react-project-dark.webp" alt="A React project in the dark theme: src/App.jsx, Vite running in the terminal, and the app in the preview" width="900">

### Databases

<img src="docs/images/databases.webp" alt="The Databases panel: a MariaDB database with sample tables and 50 users in a data grid" width="900">

Add MariaDB, PostgreSQL, MongoDB, Redis or SQLite to a project from the Databases panel. Each server runs next to the project, reachable by its name (`mariadb`, `postgres`, `mongo`, `redis`) and never from the internet. One click merges the connection settings into your `.env`.

- **Data grid**: browse a table, filter, sort, add, edit and delete rows. See and change the structure of a table.
- **SQL editor** for MariaDB, PostgreSQL and SQLite, a document view for MongoDB and a key browser for Redis.
- **Commands**: predefined actions such as table sizes, the process list, create a user or a database, truncate or reset. In a Laravel project, migrations run from here too.
- **Test data**: load sample users, posts, products and orders, or fill any table with fake rows picked from the column names (emails, phones, prices, dates).
- **Import and export**: import a `.sql` dump, export a whole database as SQL, or one table as CSV, JSON or SQL.

### Editor

The layout follows VS Code: an activity bar, a file explorer with file icons, tabs and breadcrumbs, the terminal underneath and the output or preview on the right. Panels can be resized or hidden, and sizes are remembered. There is a light and a dark theme, and it works on phones and tablets.

Shortcuts: `Ctrl+Enter` run, `Ctrl+P` go to a file or run a command, `Ctrl+B` files, `Ctrl+\` output, `Ctrl+.` focus mode, `` Ctrl+` `` terminal, `Ctrl+,` settings (`Cmd` on a Mac).

## Self-host

You need Docker with Compose v2. Snippets need nothing else; projects and databases need a little host setup, described [below](#projects-and-databases).

```bash
git clone https://github.com/toscani-tenekeu/runverse.git
cd runverse && docker compose up -d
./scripts/languages.sh python cpp java bash   # or: ./scripts/languages.sh all
./scripts/languages.sh laravel django           # quick framework starters, or: ./scripts/languages.sh frameworks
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

### Projects and databases

Projects are off until you turn them on. They need a Linux host where you are root, because each project runs in its own [gVisor](https://gvisor.dev) container.

1. Prepare the host once, as root. This installs gVisor (`runsc`), creates an XFS file system mounted at `/var/lib/runverse-ws` (a sparse file, one disk quota per project), and loads a firewall that keeps projects away from the host and private networks. It prints the Docker group id at the end.

   ```bash
   sudo ./scripts/workspaces-host.sh            # WS_STORAGE_GB=100 by default
   ```

2. Build the project image (PHP, Node, Python, Go, git, database clients) and the project templates. This takes a while and a few GB of disk.

   ```bash
   sudo ./scripts/workspaces.sh build           # or: images, or: templates laravel react
   ```

3. Point a wildcard DNS name at Runverse (for example `*.example.com`), so each dev server gets its own address like `rv-<id>-5173.example.com`.

4. Add these lines to `.env`, then `docker compose up -d`:

   ```bash
   COMPOSE_FILE=docker-compose.yml:docker-compose.workspaces.yml
   WORKSPACES=true
   WS_PREVIEW_URL=https://rv-{id}-{port}.example.com
   WS_APP_ORIGIN=https://runverse.example.com   # the only page allowed to frame a preview
   RUNVERSE_HOSTS=runverse.example.com          # other names under the wildcard get a plain 404
   DOCKER_GID=985                               # printed by workspaces-host.sh
   ```

`./scripts/workspaces.sh status` lists the running projects and the disk they use. Limits can be changed in `.env` too: `WS_MAX_RUNNING` (12 at once), `WS_MEMORY_MB` (1536), `WS_CPUS` (1), `WS_DISK_MB` (3072), `WS_IDLE_MINUTES` (30) and `WS_CREATES_PER_HOUR` (10 per visitor IP). The full list is at the top of [`scripts/workspaces.sh`](scripts/workspaces.sh).

Databases need no extra setup: the first time someone adds one, Runverse pulls its image (`mariadb:11.4`, `postgres:17-alpine`, `mongo:8.0`, `redis:7.4-alpine`) and starts it next to the project, with 256 MB of memory and 512 MB of disk.

The API talks to Docker through its socket to create these containers. Code inside a project never sees the socket: it runs in gVisor, as a normal user, with no capabilities, on a network that cannot reach the API.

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
| `COMPOSE_FILE` | (unset) | `docker-compose.yml:docker-compose.workspaces.yml` to add projects |
| `WORKSPACES` | `false` | `true` turns projects on (see [Projects and databases](#projects-and-databases)) |
| `WS_PREVIEW_URL` | `https://rv-{id}-{port}.kmerhosting.com` | Address of a project's dev server; `{id}` and `{port}` are filled in |
| `WS_APP_ORIGIN` | (empty) | Your Runverse address, the only page allowed to show a preview in a frame |
| `WS_HOST_ROOT` | `/var/lib/runverse-ws` | Project storage prepared by `workspaces-host.sh` |
| `DOCKER_GID` | `999` | Group id of `/var/run/docker.sock` on the host |

### Update

```bash
git pull && docker compose up -d --build
```

Installed languages and share links live in Docker volumes, and project files in `/var/lib/runverse-ws`, so they survive updates. After a change in `docker/workspace/`, rebuild the project image and templates with `./scripts/workspaces.sh build`. Piston is built from `piston/Dockerfile` (it only raises the request size limit), so the first update restarts the code runner.

## Architecture

```
browser ──▶ frontend (nginx) ──▶ /           redirects to the editor (landing page if enabled)
                             ├─▶ /editor/*   React app (builds frontend framework projects itself)
                             ├─▶ /app/vendor React, Vue, Svelte… served to the preview
                             ├─▶ /api/*  ──▶ api (Node + Fastify) ──▶ piston (sandbox: languages and quick framework starters)
                             │                     ├─ SQLite (share links)
                             │                     └─ Docker ──▶ one gVisor container per project
                             │                                   └─ database containers (mariadb, postgres, mongo, redis)
                             └─▶ rv-<id>-<port>.*  ──▶ api ──▶ the project's dev server (preview)
```

| Path | What |
|---|---|
| [`landing/`](landing) | The landing page, plain HTML, CSS and JS. Only served when `RUNVERSE_LANDING=true` |
| [`web/`](web) | The editor: React 19, TanStack Router and Query, CodeMirror 6, built with Bun and Vite |
| [`api/`](api) | Fastify on Node 24: runs code through Piston, stores share links, handles sign-in and rate limits. `api/src/workspace/` runs projects (containers, files, terminals, preview proxy), `api/src/db/` their databases |
| [`piston/`](piston) | Piston's image with a larger request size limit |
| [`docker/workspace/`](docker/workspace) | The image every project runs in, and the scripts that build the templates |
| [`docker-compose.yml`](docker-compose.yml) | The `frontend`, `api` and `piston` services |
| [`docker-compose.workspaces.yml`](docker-compose.workspaces.yml) | What the `api` service needs for projects |

Language metadata (names, starter code, Piston packages) lives in [`api/src/languages.ts`](api/src/languages.ts), the quick framework starters in [`api/src/frameworks.ts`](api/src/frameworks.ts), and the project templates in [`api/src/workspace/templates.ts`](api/src/workspace/templates.ts). Backend frameworks answer requests through the harnesses in [`api/src/harness.ts`](api/src/harness.ts); frontend projects are built by [`web/src/bundler.ts`](web/src/bundler.ts).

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

It fast-forwards `main`, stops unless `main` is exactly at the release tag, stops if less than 3 GB of disk is free, rebuilds `frontend` and `api` with the version baked in, prunes the build cache, and checks the running version. Volumes and project files are never touched. The project image is not rebuilt by `deploy.sh`: run `./scripts/workspaces.sh build` when a release changes `docker/workspace/`.

The running version is at `GET /api/version` (`{"version":"1.1.0","commit":"abc1234"}`, open even with sign-in on) and at the bottom of the editor's Settings.

## Hosting

runverse.kmerhosting.com runs on host77 from `/opt/runverse` (a checkout of `main`, with `.env` next to it: `RUNVERSE_BIND=127.0.0.1`, `RUNVERSE_PORT=8095`, `RUNVERSE_LANDING=true`). Nothing on the host proxies it: a Cloudflare Tunnel (`cloudflared`, a systemd service installed with `cloudflared service install <token>`) sends `runverse.kmerhosting.com` to `http://127.0.0.1:8095`, and Cloudflare terminates TLS. The stack does not use or touch the host's nginx or anything else on that machine.

Projects are on there. Previews use `rv-<id>-<port>.kmerhosting.com`: a proxied wildcard `*.kmerhosting.com` record points at the same tunnel, and `RUNVERSE_HOSTS=runverse.kmerhosting.com` makes every other name under it a plain 404. `.env` also has `COMPOSE_FILE`, `WORKSPACES=true`, `WS_PREVIEW_URL`, `WS_APP_ORIGIN=https://runverse.kmerhosting.com` and `DOCKER_GID`. Project files are in `/var/lib/runverse-ws`.

To deploy a release there:

```bash
ssh host77
cd /opt/runverse && ./scripts/deploy.sh          # or ./scripts/deploy.sh v1.2.0
./scripts/languages.sh all                       # only for a new install or new languages/frameworks
./scripts/workspaces.sh build                    # only when the release changes docker/workspace/
```

host77 has no `gh`, so releases are cut from a clone on another machine (`./scripts/release.sh X.Y.Z`), then deployed with `ssh host77 'cd /opt/runverse && ./scripts/deploy.sh vX.Y.Z'`.

Logs: `docker compose logs --tail 50 api frontend` in `/opt/runverse`, `./scripts/workspaces.sh status` for running projects, and `journalctl -u cloudflared` for the tunnel.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](https://github.com/toscani-tenekeu/runverse/blob/main/CONTRIBUTING.md) to get started, and report vulnerabilities privately as described in [SECURITY.md](https://github.com/toscani-tenekeu/runverse/blob/main/SECURITY.md).

## License

[MIT](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE)
