# Changelog

Notable changes to Runverse. Dates are YYYY-MM-DD.

## 2.2.3 (2026-12-14)

- A project made before signing in now moves to your account when you open it, and uses your Compute Fuel. It no longer stops with the anonymous demo's "used up" message.

### Fixed
- Describe the change (#PR)

## 2.2.2 (2026-12-14)

### Changed
- In a project, the out-of-fuel banner blinks when it appears (#121)

## 2.2.1 (2026-12-14)

### Fixed
- The account badge and "Open your account" open the account page again instead of "This page doesn't exist." (#119)

## 2.2.0 (2026-12-14)

### Changed
- The start page asks first what you want to start: three blocks, Languages (one file of code with its output), Frameworks (a small starter with a live preview) and Projects (a real app with a terminal and a dev server), each with a line on what it gives. Clicking a block shows its items, and the URL remembers it (`/editor#languages`, `#frameworks`, `#projects`), so Back closes it. The Frameworks block points to Projects for building a real app, so a real Laravel project is no longer mistaken for the Laravel starter ([#118](https://github.com/toscani-tenekeu/runverse/pull/118))
- The project lifetime (1 to 30 days) is picked inside the Projects block, and "My projects" in the editor's command palette opens `/editor#my-projects` ([#118](https://github.com/toscani-tenekeu/runverse/pull/118))

## 2.1.2 (2026-12-14)

### Fixed
- The recovery key dialog (now "Save your link and recovery key") saves the link and the key together, since you need both to get a project back: "Copy link and key" copies both, and "Download link and key" writes both, labelled, to the text file ([#117](https://github.com/toscani-tenekeu/runverse/pull/117))

## 2.1.1 (2026-12-14)

### Fixed
- Go runs no longer get killed while compiling: the Go package compiles the standard library once when it is installed, so a run compiles only its own code (under a second of CPU time instead of 10 to 30 s). Run `./scripts/languages.sh go` again on your server to get it ([#115](https://github.com/toscani-tenekeu/runverse/pull/115))
- TypeScript runs get 30 s to compile instead of 10 s, so `tsc` no longer gets killed on a busy or slow machine ([#115](https://github.com/toscani-tenekeu/runverse/pull/115))

### Changed
- CI installs Go and TypeScript too, and the smoke test runs them three times each ([#115](https://github.com/toscani-tenekeu/runverse/pull/115))

## 2.1.0 (2026-12-14)

### Added
- The editor terminal can hold several sessions: open one with +, switch between them in the list on the right and close one with its trash button, like VS Code ([#113](https://github.com/toscani-tenekeu/runverse/pull/113))

### Changed
- The terminal panel's title bar is slimmer, so the terminal gets more room, in the editor and in projects ([#113](https://github.com/toscani-tenekeu/runverse/pull/113))
- The editor's top bar keeps Import, Export, Share and Start over in its "…" menu only, and Import and Export have clearer icons ([#113](https://github.com/toscani-tenekeu/runverse/pull/113))

### Fixed
- The Explorer title sits at the top of the files panel again, with the files right under it, and the project explorer's header no longer picks up the editor's styles ([#113](https://github.com/toscani-tenekeu/runverse/pull/113))

## 2.0.0 (2026-12-13)

Runverse is now a Rust server and a SolidJS editor, released under the AGPL-3.0. The API stays the same, so existing links, projects and settings keep working.

### Changed
- The API server is rewritten in Rust (axum, tokio), replacing the Node/Fastify server, with the same routes and responses ([#108](https://github.com/toscani-tenekeu/runverse/pull/108))
- The editor is rewritten in SolidJS (Vite, TypeScript, Kobalte), replacing the React app ([#108](https://github.com/toscani-tenekeu/runverse/pull/108))
- Runverse is now licensed under the GNU AGPL-3.0-or-later ([#108](https://github.com/toscani-tenekeu/runverse/pull/108))
- `scripts/auth.sh` and `scripts/languages.sh` call the new `runverse-server auth-cli` and `runverse-server install` ([#108](https://github.com/toscani-tenekeu/runverse/pull/108))

### Added
- CI on every pull request: clippy and server tests, the editor build, and the whole Docker stack with the smoke test and an end-to-end test of projects, previews, the terminal and every database engine ([#109](https://github.com/toscani-tenekeu/runverse/pull/109))

### Fixed
- Project MongoDB databases start again on current MongoDB 8.0 images ([#109](https://github.com/toscani-tenekeu/runverse/pull/109))
- `scripts/smoke.sh` waits for the language list instead of skipping the language checks ([#109](https://github.com/toscani-tenekeu/runverse/pull/109))
- Point the default preview address at host77 ([#107](https://github.com/toscani-tenekeu/runverse/pull/107))

### Upgrading
Rebuild and restart with `./scripts/deploy.sh v2.0.0`, or `docker compose build && docker compose up -d`. The data volume is read as before. Piston packages installed earlier stay installed.

## 1.6.3 (2026-12-08)

### Fixed
- Use the landing page fonts instead of IBM Plex ([#105](https://github.com/toscani-tenekeu/runverse/pull/105))

## 1.6.2 (2026-12-08)

### Fixed
- Stop Cloudflare rewrites from breaking the account pages (#102) ([#103](https://github.com/toscani-tenekeu/runverse/pull/103))

## 1.6.1 (2026-12-08)

### Fixed
- The account pages follow Runverse's design (#100) ([#101](https://github.com/toscani-tenekeu/runverse/pull/101))

## 1.6.0 (2026-12-08)

### Added
- Hosted plans end to end: accounts, metering, allowances, per-plan limits, subscriptions (#98) ([#99](https://github.com/toscani-tenekeu/runverse/pull/99))

## 1.5.0 (2026-12-08)

### Added
- Compute Fuel top-ups through KmerHosting, off by default ([#77](https://github.com/toscani-tenekeu/runverse/pull/77))

## 1.4.5 (2026-12-08)

### Fixed
- Name the hosted plans Runverse 1, Runverse 2 and Runverse 3 ([#97](https://github.com/toscani-tenekeu/runverse/pull/97))

## 1.4.4 (2026-12-08)

### Fixed
- Name the cloud plans Cloud 1, Cloud 2 and Cloud 3 ([#95](https://github.com/toscani-tenekeu/runverse/pull/95))
- Swap the plan names: Cloud Pro at 6 USD, Cloud Plus at 25 USD ([#93](https://github.com/toscani-tenekeu/runverse/pull/93))

## 1.4.3 (2026-12-08)

### Added
- Projects get 1 vCPU and 2 GB of memory by default ([#89](https://github.com/toscani-tenekeu/runverse/pull/89))

### Fixed
- Previews pass the visitor's real address to dev servers ([#91](https://github.com/toscani-tenekeu/runverse/pull/91))
- Withhold every KmerHosting cookie from previews; editor and API only framable by Runverse ([#87](https://github.com/toscani-tenekeu/runverse/pull/87))

## 1.4.2 (2026-12-08)

### Fixed
- Cloud Starter at 50 Compute Fuel per day ([#86](https://github.com/toscani-tenekeu/runverse/pull/86))
- New cloud and top-up prices ([#83](https://github.com/toscani-tenekeu/runverse/pull/83))
- Give the closing buttons the same hover as the others, drop lifts and scaling ([#81](https://github.com/toscani-tenekeu/runverse/pull/81))

### Docs
- Call Runverse open-source software ([#79](https://github.com/toscani-tenekeu/runverse/pull/79))

## 1.4.1 (2026-12-08)

### Fixed
- Raise Plus, Pro and top-up prices ([#76](https://github.com/toscani-tenekeu/runverse/pull/76))

## 1.4.0 (2026-12-08)

### Added
- Add pricing with planned cloud plans and Compute Fuel ([#71](https://github.com/toscani-tenekeu/runverse/pull/71))

### Docs
- State the licence in the README ([#73](https://github.com/toscani-tenekeu/runverse/pull/73))

## 1.3.5 (2026-12-08)

### Docs
- Stop presenting Runverse as free, keep open-source ([#69](https://github.com/toscani-tenekeu/runverse/pull/69))

## 1.3.4 (2026-12-06)

### Added
- Add a GitHub link to the editor status bar, before the cursor position ([#67](https://github.com/toscani-tenekeu/runverse/pull/67))

## 1.3.3 (2026-12-06)

### Changed
- Stop the project terminal edges shaking, show frontend framework versions ([#65](https://github.com/toscani-tenekeu/runverse/pull/65))

## 1.3.2 (2026-12-06)

### Changed
- Retake README and website screenshots for the new editor ([#63](https://github.com/toscani-tenekeu/runverse/pull/63))

## 1.3.1 (2026-12-06)

### Changed
- Start page: My projects at the top, logos on New project cards ([#61](https://github.com/toscani-tenekeu/runverse/pull/61))

## 1.3.0 (2026-12-06)

### Changed
- Landing and editor UX: Run online chooser, view-based activity bar, layout toggles, project switcher ([#59](https://github.com/toscani-tenekeu/runverse/pull/59))
- README: say that abuse records keep the IP ([#57](https://github.com/toscani-tenekeu/runverse/pull/57))
- README: shorter install, online trial limits and data, no internal hosting notes ([#56](https://github.com/toscani-tenekeu/runverse/pull/56))

## 1.2.0 (2026-12-03)

### Changed
- Capacity, fair sharing and abuse limits for open workspaces ([#54](https://github.com/toscani-tenekeu/runverse/pull/54))

## 1.1.2 (2026-12-03)

### Changed
- Sweep: unlabelled database sidecars belong to the install named on their workspace network ([#53](https://github.com/toscani-tenekeu/runverse/pull/53))

## 1.1.1 (2026-12-03)

### Changed
- Previews keep cookie names (Laravel 419 fix); workspaces are deleted completely ([#48](https://github.com/toscani-tenekeu/runverse/pull/48))
- Landing page and README: projects, databases, fresh screenshots ([#50](https://github.com/toscani-tenekeu/runverse/pull/50))
- My projects, dev server autostart, extend, recovery key ([#47](https://github.com/toscani-tenekeu/runverse/pull/47))

## 1.1.0 (2026-12-03)

### Changed
- Previews on rv-<id>-<port>.kmerhosting.com, cookies fenced in, unknown hosts 404 ([#44](https://github.com/toscani-tenekeu/runverse/pull/44))
- Project workspaces: persistent, sandboxed cloud IDE projects ([#42](https://github.com/toscani-tenekeu/runverse/pull/42))
- Databases in each workspace: MariaDB, PostgreSQL, MongoDB, Redis, SQLite ([#40](https://github.com/toscani-tenekeu/runverse/pull/40))
- README: Hosting section (host77, /opt/runverse, Cloudflare Tunnel) ([#37](https://github.com/toscani-tenekeu/runverse/pull/37))
- Java package: keep a three-part version so Piston can parse it ([#39](https://github.com/toscani-tenekeu/runverse/pull/39))
- Use VS Code style file/folder icons and real language logos ([#34](https://github.com/toscani-tenekeu/runverse/pull/34))
- Match litePanel: round icon buttons, search field and palette, square activity bar ([#32](https://github.com/toscani-tenekeu/runverse/pull/32))

## 1.0.0 (2026-12-03)

### Added
- Rebuild the editor with shadcn/ui in a compact, VS Code-like layout ([#14](https://github.com/toscani-tenekeu/runverse/pull/14))
- Frameworks next to the languages (React, Vue, Laravel, Django and more) ([#12](https://github.com/toscani-tenekeu/runverse/pull/12))
- Give the code more room and add tabs, quick open and focus mode ([#10](https://github.com/toscani-tenekeu/runverse/pull/10))
- Terminal panel that runs commands in the sandbox ([#7](https://github.com/toscani-tenekeu/runverse/pull/7))
- Import files, folders and workspaces; export matches import; bigger workspaces ([#5](https://github.com/toscani-tenekeu/runverse/pull/5))
- Collapsible Files pane in the editor ([#4](https://github.com/toscani-tenekeu/runverse/pull/4))
- Sign-in for self-hosted installs, switched with scripts/auth.sh ([#3](https://github.com/toscani-tenekeu/runverse/pull/3))
- Self-hosted installs serve only the editor ([#2](https://github.com/toscani-tenekeu/runverse/pull/2))
- Editor settings bar, share dialog, deletable links; drop API reference ([#1](https://github.com/toscani-tenekeu/runverse/pull/1))

### Changed
- Terminal: reliable copy (copy on select, Ctrl+C, right-click) ([#30](https://github.com/toscani-tenekeu/runverse/pull/30))
- Release system: VERSION, /api/version, release and deploy scripts ([#29](https://github.com/toscani-tenekeu/runverse/pull/29))
- Editor: litePanel design system and a terminal that keeps the keyboard ([#26](https://github.com/toscani-tenekeu/runverse/pull/26))
- Clean terminal on open, info button for hints, Languages in home nav ([#24](https://github.com/toscani-tenekeu/runverse/pull/24))
- Landing: language and framework logos open their editor ([#22](https://github.com/toscani-tenekeu/runverse/pull/22))
- Remove donation links and the donation thank-you page ([#20](https://github.com/toscani-tenekeu/runverse/pull/20))

### Fixed
- Swap the Import and Export icons back ([#18](https://github.com/toscani-tenekeu/runverse/pull/18))

### Docs
- Add screenshots to the README ([#16](https://github.com/toscani-tenekeu/runverse/pull/16))
- Fix broken code block in the self-host section ([#8](https://github.com/toscani-tenekeu/runverse/pull/8))

## 2026-11-17

### Changed
- The editor is rebuilt with shadcn/ui and Tailwind CSS in a compact, VS Code-like layout: activity bar, file explorer with file-type icons and a right-click menu, tabs and breadcrumbs, the terminal as a bottom panel, and a slim status bar. Panels are resized by dragging and remembered.
- `Ctrl+P` opens a command palette: files and editor commands in one list.
- The language picker is searchable.

### Added
- Frameworks next to the languages: React, Vue, Svelte, Preact, Alpine.js and Tailwind CSS run in the browser; Laravel, Django, Flask, FastAPI and Express run in the sandbox, with an address bar in the preview where each request runs the app.
- `/editor` is a start page with languages and frameworks in two groups, and the editor's picker groups them too.
- The terminal of a backend framework project runs its tools (`php artisan`, `python manage.py`).
- `./scripts/languages.sh laravel django flask fastapi express` (or `frameworks`) installs the backend frameworks.

### Changed
- Piston's output limit is 2 MB, so a framework's pages fit.

## 2026-11-05

### Added
- First release: the editor with 24 languages plus HTML, CSS and JS, share links, file trees, and self-hosting with Docker Compose.
- Modern toolchains: .NET 8 (C#), Java 21, the latest Go, Node.js 22, and C17/C++20 for C and C++.
- Export a workspace as a `.zip`.
- API waitlist: the "API Reference" footer link opens a sign-up form.

### Changed
- Reset, Export and Share are now icon buttons with tooltips.
- Landing page: GitHub icon in the nav, and GitHub and editor buttons replace the "code is public" box.
