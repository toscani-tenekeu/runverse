# Contributing to Runverse

Thanks for helping. Bug reports, fixes, new languages and docs are all welcome.

## Before you start

- **Bugs and ideas**: [open an issue](https://github.com/toscani-tenekeu/runverse/issues/new/choose) first, so we can agree on the fix.
- **Security issues**: don't open a public issue. See [SECURITY.md](https://github.com/toscani-tenekeu/runverse/blob/main/SECURITY.md).
- **Small fixes** (typos, docs): send a pull request directly.

## Set up

You need Docker with Compose v2, [Rust](https://rustup.rs) (stable) and [Bun](https://bun.sh).

```bash
git clone https://github.com/toscani-tenekeu/runverse.git && cd runverse
docker compose up -d                   # Piston, API and frontend
./scripts/languages.sh python cpp      # install a few languages
cd web && bun install && bun run dev   # editor with hot reload
```

| Folder | What | Check |
|---|---|---|
| `web/` | Editor (SolidJS, TypeScript, Vite) | `bun run build` |
| `server/` | API (Rust, axum) | `cargo clippy --all-targets -- -D warnings && cargo test` |
| `landing/` | Landing page (plain HTML) | open it in a browser |
| `piston-packages/` | Custom language toolchains | `./scripts/smoke.sh` |

## Adding a language

1. Add an entry to [`server/src/languages.rs`](server/src/languages.rs) with its Piston package, file name and a hello-world template.
2. Add it to `LANGS` in [`landing/index.html`](landing/index.html).
3. Install it with `./scripts/languages.sh <id>`, then run `./scripts/smoke.sh`.

## Pull requests

- Keep each PR focused on one change.
- Make sure `web` builds, `server` passes clippy and its tests, and `./scripts/smoke.sh` passes for the languages you touched.
- CI runs on every pull request (Rust, editor build, and the full Docker stack with `scripts/smoke.sh` and `scripts/ci/e2e.py`). It must be green before merge.
- Size the version to the change and bump it in the same PR (see below).
- Write commit messages in the imperative: "Add Zig 0.14", not "Added Zig".
- Describe what changed and how you tested it. Add a screenshot for UI changes.

## Versions and releases

Runverse uses [semantic versioning](https://semver.org): `MAJOR.MINOR.PATCH`, sized to what the change does for people who run it.

| Bump | When | Example |
|---|---|---|
| `patch` | Fixes and small tweaks: nothing new to learn, nothing breaks | 2.0.0 → 2.0.1 → 2.0.5 |
| `minor` | New features or languages, new settings with safe defaults | 2.0.5 → 2.1.0 |
| `major` | Breaking changes: the API, stored data, or the setup (`.env`, Compose, host) must change | 2.1.0 → 3.0.0 |

A PR that should ship runs `./scripts/bump.sh patch|minor|major` and fills in the new `CHANGELOG.md` section it adds (Added, Changed, Fixed, with the PR number). Several small fixes can share one patch. A PR that only touches docs, CI or tests can leave the version as it is.

When a new version reaches `main`, [the release workflow](.github/workflows/release.yml) tags `vX.Y.Z` and publishes the release "Runverse X.Y.Z" with that `CHANGELOG.md` section as its notes. CI checks on every PR that a changed version goes up, matches `server/Cargo.toml` and `web/package.json`, and has its section.

By contributing, you agree that your work is released under the [GNU AGPL v3.0 or later](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE) and that you follow the [Code of Conduct](https://github.com/toscani-tenekeu/runverse/blob/main/CODE_OF_CONDUCT.md).
