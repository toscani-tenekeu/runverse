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
- Write commit messages in the imperative: "Add Zig 0.14", not "Added Zig".
- Describe what changed and how you tested it. Add a screenshot for UI changes.

By contributing, you agree that your work is released under the [GNU AGPL v3.0 or later](https://github.com/toscani-tenekeu/runverse/blob/main/LICENSE) and that you follow the [Code of Conduct](https://github.com/toscani-tenekeu/runverse/blob/main/CODE_OF_CONDUCT.md).
