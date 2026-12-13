<div align="center">

<img src="landing/favicon.svg" alt="Runverse logo" width="96" height="96">

# Runverse

**Code and run instantly. Zero config, zero setup.**

An open-source code playground for languages and frameworks, that you can host yourself, free of charge.<br>
Run a quick program in one of 24 languages, or start a real Laravel, React or Django project with a terminal, a database and a live preview.

[![Live demo](https://img.shields.io/badge/demo-runverse.kmerhosting.com-F2B630?style=flat-square)](https://runverse.kmerhosting.com)
[![CI](https://img.shields.io/github/actions/workflow/status/toscani-tenekeu/runverse/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/toscani-tenekeu/runverse/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square)](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE)
[![Docker Compose](https://img.shields.io/badge/docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](#self-host)
[![Rust](https://img.shields.io/badge/rust-axum-B7410E?style=flat-square&logo=rust&logoColor=white)](server)
[![SolidJS](https://img.shields.io/badge/solidjs-1.9-2C4F7C?style=flat-square&logo=solid&logoColor=white)](web)
[![Bun](https://img.shields.io/badge/built%20with-bun-000000?style=flat-square&logo=bun&logoColor=white)](web)

[Try it](https://runverse.kmerhosting.com/editor) | [Self-host](#self-host) | [Report a bug](https://github.com/toscani-tenekeu/runverse/issues/new)

<img src="docs/images/laravel-project.webp" alt="A Laravel project in Runverse: file tree, routes/web.php, the terminal running php artisan serve, and the welcome page in the preview" width="900">

</div>

---

## What you can do

Open [/editor](https://runverse.kmerhosting.com/editor) and pick what to build. There are two kinds of work:

- **Snippets**: a program in one of 24 languages, with its input and output. Runs in a few hundred milliseconds in a [Piston](https://github.com/engineer-man/piston) sandbox.
- **Projects**: a real app (Laravel, React, Next.js, Django and more) in its own container, with a shell, a dev server and databases.

<img src="docs/images/start-page.webp" alt="The start page: my projects on top, then languages and frameworks, then new project templates" width="900">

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
- **Limits per project**: 1 CPU, 2 GB of memory and 3 GB of disk by default.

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

## Online trial

[runverse.kmerhosting.com](https://runverse.kmerhosting.com/editor) is a public instance you can try without an account. It shares one server between everyone, so it has limits:

- A project gets 1 CPU, 2 GB of memory and 3 GB of disk. Databases get 256 MB of memory and 512 MB of disk each.
- A project sleeps after 30 minutes without activity (sooner when the server is busy) and wakes up when you open it again. Your files stay.
- Everything is deleted when its link expires: 7 days by default, 30 days at most. You can extend it from My projects.
- When all slots are taken you wait in a short queue. Each visitor can create a limited number of projects per hour and run a few at once.
- Projects can download packages (npm, Composer, pip, git) but cannot send email or reach other servers' private networks. Mining and heavy traffic are stopped.
- Usage is metered in Compute Fuel: each internet address (IPv6: each /64) gets 20 per day without signing in, refilled at 00:00 UTC. A project is paid by the address that created it. When the fuel is used up, projects stop and runs pause until the refill; files stay. Signing in with a KmerHosting account gives Runverse 1 (50 per day, free) and the paid plans on the [pricing page](https://runverse.kmerhosting.com/#pricing).

What we keep: only what you create (code, files, databases) and only until its link expires, plus your IP address next to each project to enforce the limits above, deleted with the project. The fuel counter of an address is kept under a keyed hash of the address, for 3 days. If a project is stopped for abuse (mining, flooding), that IP is kept in the abuse record so it can be blocked. No analytics, no ads, no tracking cookies; signing in is optional. Don't put real secrets or personal data in a trial project.

For real work, host your own copy: it is the same software, without these limits.

## Self-host

You need a Linux server with Docker (Compose v2).

```bash
git clone https://github.com/toscani-tenekeu/runverse.git && cd runverse
docker compose up -d
./scripts/languages.sh python javascript php bash   # pick yours, or: all
docker compose logs api                             # shows the admin password, once
```

Open **http://localhost:8085** and sign in as `admin`. That's the snippet editor, ready to use.

Good to know:

- `./scripts/languages.sh` with no arguments lists every language and framework. `all` downloads 10 to 15 GB.
- Install `bash` if you want the terminal in snippets.
- React, Vue, Svelte and the other frontend frameworks run in the browser and need nothing installed.
- `./scripts/smoke.sh` runs a hello world in each installed language to check your install.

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

`./scripts/workspaces.sh status` lists the running projects and the disk they use. Limits can be changed in `.env` too: `WS_MAX_RUNNING` (12 at once), `WS_MEMORY_MB` (2048), `WS_CPUS` (1), `WS_DISK_MB` (3072), `WS_IDLE_MINUTES` (30) and `WS_CREATES_PER_HOUR` (10 per visitor IP). The full list is at the top of [`scripts/workspaces.sh`](scripts/workspaces.sh).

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
| `WS_PREVIEW_URL` | `https://rv-{id}-{port}.host77.kmerhosting.com` | Address of a project's dev server; `{id}` and `{port}` are filled in |
| `WS_APP_ORIGIN` | (empty) | Your Runverse address, the only page allowed to show a preview in a frame |
| `WS_HOST_ROOT` | `/var/lib/runverse-ws` | Project storage prepared by `workspaces-host.sh` |
| `DOCKER_GID` | `999` | Group id of `/var/run/docker.sock` on the host |

### Hosted plans (Compute Fuel)

Meant for the hosted service; leave them off on your own server. With `FUEL_TOPUPS=true` (or `HOSTED_PLANS=true`) and the KmerHosting settings below, Runverse:

- lets visitors sign in with a KmerHosting account (`/api/account`, also at `/account`). Every account has a plan: Runverse 1 ($0, 50 Compute Fuel per day), Runverse 2 ($6 a month, 9,000) or Runverse 3 ($25 a month, 45,000). Plans, prices and limits are in [`server/src/fuel/plans.rs`](server/src/fuel/plans.rs). Projects made while signed in belong to the account (any browser can open them) and get the plan's limits: size, disk, kept and running projects, sleep delay, database memory and disk;
- keeps the editor open without sign-in as an anonymous demo: 20 Compute Fuel per day per address (IPv6 per /64), kept as a keyed hash for 3 days. An anonymous project is paid by the address that created it;
- meters every running project (workspace and databases) each minute, and every snippet run: Compute Fuel = vCPU-minutes used + 20 x GB-hours of memory reserved + 50 x GB sent to the internet. Data sent out is read from each project's bridge (`/sys/devices/virtual/net`, mounted read-only), so traffic to the project's own databases is not counted, plus what its previews send. Usage takes from the period's allowance first, then from bought fuel (which never expires), and never goes below zero. When the tank is empty, projects stop and runs pause; files are kept;
- takes payments through the KmerHosting charge-request API: the customer approves every payment (a month of a plan, or a top-up of `FUEL_PACK_FUEL` for `FUEL_PACK_USD_MICROS`, on paid plans only) on the KmerHosting dashboard. Nothing is charged automatically: the renewal opens 7 days before a month ends, and an account not renewed within 3 days after goes back to Runverse 1. It needs a merchant key and an OAuth client registered by KmerHosting (the contract is at the top of [`server/src/fuel/kmerhosting.rs`](server/src/fuel/kmerhosting.rs)). A refund on KmerHosting does not take anything back in Runverse.

| Variable | Default | Description |
|---|---|---|
| `FUEL_TOPUPS` | `false` | `true` turns the hosted plans on, if the three settings below are also set |
| `FUEL_PUBLIC_URL` | (empty) | Your Runverse address (`https://...`) |
| `FUEL_KH_CLIENT_ID` | (empty) | OAuth client registered with KmerHosting, with the redirect address `<FUEL_PUBLIC_URL>/api/fuel/callback` |
| `FUEL_KH_API_KEY` | (empty) | Server key for payment requests. Keep it in `.env` only |
| `FUEL_PACK_USD_MICROS` | `3000000` | Price of a top-up in millionths of a US dollar (3 USD) |
| `FUEL_PACK_FUEL` | `4000` | Compute Fuel in a top-up |
| `FUEL_METER_SECONDS` | `60` | How often running projects are metered |

### Update

```bash
git pull && docker compose up -d --build
```

Installed languages and share links live in Docker volumes, and project files in `/var/lib/runverse-ws`, so they survive updates. After a change in `docker/workspace/`, rebuild the project image and templates with `./scripts/workspaces.sh build`. Piston is built from `piston/Dockerfile` (it only raises the request size limit), so the first update restarts the code runner.

## Architecture

```
browser ──▶ frontend (nginx) ──▶ /           redirects to the editor (landing page if enabled)
                             ├─▶ /editor/*   SolidJS app (builds frontend framework projects itself)
                             ├─▶ /app/vendor React, Vue, Svelte… served to the preview
                             ├─▶ /api/*  ──▶ api (Rust, axum) ──▶ piston (sandbox: languages and quick framework starters)
                             │                     ├─ SQLite (share links)
                             │                     └─ Docker ──▶ one gVisor container per project
                             │                                   └─ database containers (mariadb, postgres, mongo, redis)
                             └─▶ rv-<id>-<port>.*  ──▶ api ──▶ the project's dev server (preview)
```

| Path | What |
|---|---|
| [`landing/`](landing) | The landing page, plain HTML, CSS and JS. Only served when `RUNVERSE_LANDING=true` |
| [`web/`](web) | The editor: SolidJS and TypeScript, Solid Router, CodeMirror 6, built with Bun and Vite ([conventions](web/CONVENTIONS.md)) |
| [`server/`](server) | The API in Rust (axum, tokio, rusqlite): runs code through Piston, stores share links, handles sign-in and rate limits. `server/src/workspace/` runs projects (containers, files, terminals, preview proxy), `server/src/db/` their databases ([module map](server/MODULES.md)) |
| [`piston/`](piston) | Piston's image with a larger request size limit |
| [`docker/workspace/`](docker/workspace) | The image every project runs in, and the scripts that build the templates |
| [`docker-compose.yml`](docker-compose.yml) | The `frontend`, `api` and `piston` services |
| [`docker-compose.workspaces.yml`](docker-compose.workspaces.yml) | What the `api` service needs for projects |

Language metadata (names, starter code, Piston packages) lives in [`server/src/languages.rs`](server/src/languages.rs), the quick framework starters in [`server/src/frameworks.rs`](server/src/frameworks.rs), and the project templates in [`server/src/workspace/templates.rs`](server/src/workspace/templates.rs). Backend frameworks answer requests through the harnesses in [`server/src/harness.rs`](server/src/harness.rs); frontend projects are built by [`web/src/bundler.ts`](web/src/bundler.ts).

## Development

You need Docker with Compose v2, [Rust](https://rustup.rs) (stable) and [Bun](https://bun.sh). From the repository root:

```bash
docker compose up -d                     # Piston + API (+ frontend)
(cd web && bun install && bun run dev)   # editor at http://localhost:5173/editor; /api goes to localhost:8085 (or $API_URL)
(cd server && cargo test)                # the API: cargo build, cargo clippy --all-targets -- -D warnings, cargo test
```

Every pull request runs [CI](.github/workflows/ci.yml): clippy and the server's tests, the editor build (`bun run build`), and the whole stack in Docker Compose with gVisor projects, checked by [`scripts/smoke.sh`](scripts/smoke.sh) and [`scripts/ci/e2e.py`](scripts/ci/e2e.py).

## Releases

The version lives in [`VERSION`](VERSION) (semver), sized to each change: patch for fixes, minor for features, major for breaking changes ([CONTRIBUTING.md](CONTRIBUTING.md#versions-and-releases) has the rule).

```bash
./scripts/bump.sh patch   # or minor, major, or an exact X.Y.Z; adds a CHANGELOG.md section to fill in
```

Commit the bump with the change. When it is merged into `main`, [the release workflow](.github/workflows/release.yml) tags `vX.Y.Z` and publishes the GitHub release with that `CHANGELOG.md` section as notes, marked Latest. A version that already has its tag publishes nothing. `./scripts/release.sh` still cuts a release by hand from `main` (bump, changelog from merged PRs, tag, push, release).

To deploy, on the server, in the checkout Docker Compose runs from:

```bash
./scripts/deploy.sh          # the latest release (or ./scripts/deploy.sh v1.2.0)
```

It fast-forwards `main`, stops unless `main` is exactly at the release tag, stops if less than 3 GB of disk is free, rebuilds `frontend` and `api` with the version baked in, prunes the build cache, and checks the running version. Volumes and project files are never touched. The project image is not rebuilt by `deploy.sh`: run `./scripts/workspaces.sh build` when a release changes `docker/workspace/`.

The running version is at `GET /api/version` (`{"version":"1.1.0","commit":"abc1234"}`, open even with sign-in on) and at the bottom of the editor's Settings.


## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](https://github.com/toscani-tenekeu/runverse/blob/main/CONTRIBUTING.md) to get started, and report vulnerabilities privately as described in [SECURITY.md](https://github.com/toscani-tenekeu/runverse/blob/main/SECURITY.md).

## License

Runverse is free software under the [GNU Affero General Public License v3.0](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE) (AGPL-3.0-or-later). If you run a modified version for others over a network, you must offer them its source code.
