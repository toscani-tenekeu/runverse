# Runverse server (Rust): module map and contracts

This crate replaces the Node/Fastify API in `api/`. It must be a drop-in replacement: the `web/` frontend,
`docker-compose.yml`, the scripts and the existing `$DATA_DIR` files keep working unchanged.

## The rules (read before writing code)

1. **100% native Rust.** This is a complete transformation, not a wrapper. No Node runtime, no shelling out to
   `node`/`tsx`/`bun`, and no JavaScript kept on the server side. Don't spawn `tar`, `cp`, `chmod` or similar
   tools either: use the crates (`tar`, `flate2`, `zip`, `std::fs`, `tokio::fs`). The only processes are the
   ones the TypeScript ran *inside containers* through the Docker exec API.
   *Exception, which is data, not server code:* the harness sources in `src/harness.rs` (the Express
   `__rv_serve.js`, plus the Python and PHP harnesses) and the framework templates. Piston runs them inside
   the user's sandbox.
2. **Write idiomatic Rust:** axum 0.8 + tokio, typed errors (`thiserror`, plus `anyhow` at the edges), serde models,
   rusqlite, and hyper for the Docker socket. Prefer data types over stringly-typed maps where the shape is fixed.
3. **Wire compatibility is a hard requirement.** Keep everything the TypeScript had:
   - routes, methods and status codes;
   - JSON field names and key order;
   - error bodies;
   - cookie names and attributes;
   - WebSocket paths and frames;
   - env vars and their defaults;
   - SQLite schemas in `runverse.db` and `databases.db`, and `auth.json`;
   - Docker labels, names and networks;
   - rate limits.

   When the TypeScript has a quirk, keep it and leave a comment, unless it is a crash.
4. **Ownership.** Each group edits only its own files, listed below. If you need a change in a file
   another group owns, keep the current signature and report the change you need.
5. Port function by function. Every `todo!("port of <ts file>:<function>")` names the code to port. A `todo!` must never
   run on the default path (workspaces off, hosted plans off). Panics in handlers become a 502 (see `server.rs`), but
   startup code must not panic.
6. `cargo build`, `cargo clippy --all-targets` and `cargo test` must stay clean. Silence skeleton warnings with
   module-level `#![allow(...)]` only, and remove them as you finish a module. Port the TypeScript tests next
   to the code (`#[cfg(test)]`).

## Contracts every group uses

- **State.**
  - `state::AppState` is `Clone` (an `Arc<App>`), and handlers take `State(app): State<AppState>`.
  - `App` has these fields: `config`, `store` (runverse.db), `auth`, `piston`, `http` (a shared reqwest client), `runtimes` (cache),
    and one state struct per group (`workspace: workspace::State`, `limits: limits::State`, `db: db::State`,
    `fuel: fuel::State`). Each group's struct lives in that group's `mod.rs` and is built by
    `State::new(&Config, &Store) -> anyhow::Result<Self>`, in this order: workspace, limits, db, fuel. That order
    matters, because a group may need the tables of an earlier one.
  - Background tasks hold `app.downgrade()` (a `WeakAppState`) and stop when `upgrade()` fails.
- **Cross-module calls are direct functions taking `&AppState`.** They replace the TypeScript's mutable hook
  arrays and circular imports. For example, `workspace::runtime::start` calls `limits::slots::can_start(app, id)`
  and `app.hosted().start_gate(id)`.
- **Hosted plans.**
  - The TypeScript's mutable `hosted` object is `hosted::Hosted`, a trait whose methods all have the self-hosted
    defaults.
  - `app.hosted()` returns the installed implementation, or `NotHosted`.
  - `fuel::init` installs its implementation with `app.set_hosted(Arc<dyn Hosted>)`.
  - Use `hosted::Req { headers, visitor }` wherever the TS passed a `FastifyRequest`.
  - `FuelEmpty::body()` gives `{message, limit:'fuel', link}` and `FuelEmpty::response()` gives the 402.
- **Errors.**
  - `error::ApiError { status, body, headers }` implements `IntoResponse`, and handlers return
    `error::ApiResult`.
  - `ApiError::new(status, msg)` gives `{message}`. `ApiError::internal(e)` logs the error and gives the root 502
    `{"message":"The code runner is not responding. Try again in a moment."}`. `From<anyhow::Error>` is the same 502.
  - **Always build JSON replies with `error::json_response(status, &body)`** (or `error::message`), never `axum::Json`.
    It sets Fastify's `application/json; charset=utf-8` and prints numbers like `JSON.stringify` (`30.0` becomes
    `30`). For WebSocket text frames, use `error::to_js_json(&value)`.
  - `error::no_content()` is the 204 reply.
- **Bodies.**
  - `body::Body` is an extractor that parses like Fastify:
    - no body gives `Parsed::Undefined`;
    - JSON, text and the octet-stream data (50 MB at the root, see `Parsers::ROOT`) are parsed;
    - an empty or invalid JSON body is 400, an unsupported type is 415, and a body over the limit is 413.
  - Its rejection is the root 502.
  - Scopes that the TS registered *before* the octet-stream parser was added use `body::parse_body` with their own `Parsers`:
    the db scope uses `Parsers::default()`, and the fuel scope uses `Parsers::FUEL` (forms of at most 2048 bytes).
- **Validation.**
  - `validate::validate(&schema, &mut value, "body")` is the Ajv subset Fastify used: coerceTypes `array`,
    useDefaults, removeAdditional, and the first error only.
  - The message reads like Fastify's (`body/files must NOT have fewer than 1 items`). Reply 400 `{message}`.
  - Keep each schema's key order as in the TS (serde_json has `preserve_order`).
- **Rate limits.**
  - `ratelimit::rate_limit(max, window)` and `rate_limit_with(max, window, responder)` are tower layers. Put them on
    a route with `.route_layer(...)`.
  - Each layer has its own counter (per route, as in @fastify/rate-limit), keyed by the visitor key, with a fixed
    window, at most 5000 keys, the `x-ratelimit-*` headers, and the 429 body `Slow down a little: you can try again in {after}.`.
  - Use the constants `MINUTE` and `HOUR`.
- **Visitor.** `limits::identity::Visitor` is an extractor (cached in request extensions), and
  `visitor_of(&mut Parts)` gives the same value. Its key is the IPv4 address or the IPv6 /64.
- **Docker.**
  - Use `app.workspace.docker` (a `workspace::docker::Docker`), which is HTTP over the unix socket
    `DOCKER_SOCKET` (default `/var/run/docker.sock`).
  - `docker(method, path, body, timeout)` returns `{status, data}`. `call` and `call_with` deserialize the reply,
    and `request_raw` handles tar bodies.
  - `exec_collect`, `exec_input` and `exec_stream` handle execs; `demux` splits a multiplexed stream; `filters`
    encodes a query.
  - Errors are `DockerError { status (0 = transport), message, io }`.
  - The db group wraps this in `db::docker`.
- **Workspace files for the db group.** `db::files::WorkspaceFiles` is an async trait. The workspace group installs
  it with `app.db.set_workspace_files(..)`; until then, `db::files::builtin()` is the fallback.
- **Logging.** Use `tracing` (`info!`, `warn!`, `error!`), with the TypeScript's messages where scripts or people read them.

## Request pipeline (`server::build_router`)

Layers run outermost first:

1. **Upgrade dispatch.** Any request with `Upgrade` and `Connection: upgrade` goes to
   `workspace::workspace_upgrade(app, req)`, before any hook. This matches Node's `'upgrade'` event.
2. **Panic guard.** A panic becomes a 502 with the root message.
3. **`limits::middleware`.** Fair-sharing buckets, bans, create, run and start gates, and the owner record after a create.
4. **Sign-in hook.** Gives 401 `Sign in to continue.`. It skips non-`/api/` paths, `/api/health`,
   `/api/version` and `/api/auth/*`.
5. **CSRF hook.** Gives 403 `This request did not come from Runverse.`.
6. **`workspace::guard_database_routes`.**
7. **Routes.** All groups' routes are merged into one router, with route-level rate limits.
8. **Fallback.** Fastify's 404 `{"message":"Route GET:/x?q not found","error":"Not Found","statusCode":404}`,
   also for a known path with an unknown method.

The router also sets `DefaultBodyLimit` to the app's bodyLimit. axum's matchit falls back from a static
segment to a parameter, as find-my-way does (tested in `server::tests::static_segments_fall_back_to_params`).

Startup (`server::run`) runs these steps in order:

1. `AppState::new`;
2. `auth.init` (the banner);
3. `limits::init`;
4. build the router;
5. `db::reconnect_running`, spawned only when WS is enabled;
6. purge expired links, now and every hour;
7. `fuel::init`;
8. `workspace::runtime::init_workspaces`;
9. `bind_address()`, then listen on `PORT`;
10. when WS is enabled, `workspace::preview::start_preview_server(host, WS_PREVIEW_LISTEN_PORT)`.

The binary is `runverse-server`:
- with no arguments (or `serve`), it runs the server;
- `runverse-server auth-cli <status|on|off|reset>` replaces `node dist/auth-cli.js`;
- `runverse-server install <language ...>` replaces `node dist/install.js`.

## Modules

Owner groups: **core**, **limits-fuel**, **workspace**, **databases**.

### core (complete)

| Module | Ports | Public API |
| --- | --- | --- |
| `main.rs` | `server.ts` entry, `auth-cli.ts`, `install.ts` entry | Tracing setup and subcommand dispatch. |
| `lib.rs` | (none) | Declares the modules. |
| `state.rs` | (none) | `AppState` (Deref to `App`), `WeakAppState`. `AppState::new(Config)` builds everything; `hosted()` gives the installed hooks; `set_hosted(Arc<dyn Hosted>)` installs them (once); `downgrade()` gives a weak handle. |
| `config.rs` | constants in `server.ts`, `auth.ts`, `db.ts`, `piston.ts` | `Config` (`from_env`, `for_tests`). JavaScript number helpers: `js_number` (`Number(s)`), `js_round` (`Math.round`), `env_number` (`Number(env ?? d)`), `env_num_or` (`Number(env) \|\| d`), `env_str`, `js_fmt` (a number printed as JS prints it). Also `now_ms`, and `origin_of` (`new URL(s).origin`). |
| `error.rs` | Fastify reply and error handler | `ApiError`, `ApiResult`, `INTERNAL_MESSAGE`. `json_response` gives a JSON reply; `message` gives `{message}`; `no_content` gives a 204; `to_js_json` and `js_numbers` print and fix numbers the way `JSON.stringify` does. |
| `body.rs` | Fastify content-type parsers | `Parsed`, `Parsers` (`ROOT`, `FUEL`), `BodyError` (the 502 when it is the reply), `parse_body`, and the `Body` extractor. |
| `validate.rs` | Ajv as Fastify configured it | `validate(schema, &mut data, var) -> Result<(), String>`. |
| `ratelimit.rs` | `@fastify/rate-limit` | `rate_limit`, `rate_limit_with` and `Responder` (layers); `Limiter` and `Hit` (counters); `format_ms` (`@lukeed/ms`); `MINUTE`, `HOUR`, `CACHE`. |
| `util.rs` | `node:crypto` helpers | `random_id`, `random_bytes`, `random_hex`, `random_base64url` (random values); `hex` and `from_hex`; `base64url`; `timing_safe_eq`. |
| `hosted.rs` | `hosted.ts` | `Hosted` trait (hooks with self-hosted defaults), `NotHosted`, `Req`, `FuelEmpty` (`body`, `response`), `ProjectSpec`, `DbSpec`, `AccountLimits`. |
| `store.rs` | `db.ts` | `Store` (runverse.db: `open`, `in_memory`, `with_conn`, `save`, `get`, `purge_expired`, `check_token`, `delete`, `set_link_expiry`), plus `CodeFile`, `Snippet`, `LinkKind`, `StoredSnippet`, `Saved`. |
| `auth.rs` | `auth.ts` | `Auth` (`auth.json` with an mtime cache: `init`, `is_enabled`, `status`, `switch_on`, `switch_off`, `reset_password`, `check_login`, `new_session`, `username`, `valid_session`). Also `derive` (scrypt), `credentials_banner`, `COOKIE`, `SESSION_MS`. |
| `auth_cli.rs` | `auth-cli.ts` | `run(config, cmd) -> exit code`. |
| `install.rs` | `install.ts` | `run(piston, languages) -> exit code`. |
| `piston.rs` | `piston.ts` | `Piston` (`runtimes`, `packages`, `install`, `execute`), plus `PistonRuntime`, `PistonPackage`, `Stage`, `PistonResult`, `ExecuteRequest`, and `compare_versions`. |
| `harness.rs` | `harness.ts` | `harness_for(id)` gives the file Piston runs first for a backend framework; `split_response(stdout)` gives the log and the response. Also `RESPONSE_MARK`, `HttpRequest`, `HarnessFile`. |
| `languages.rs` | `languages.ts` | `LANGUAGES` (in the same order as TS), `by_id`, plus `Language`, `Group`, `Kind`, `LangFile`. |
| `frameworks.rs` | `frameworks.ts` | `frameworks()` gives the framework entries with their template files. |
| `server.rs` | `server.ts` | `build_router`, `core_router`, `run`. Helpers: `check_code`, `adapt_files`, `terminal_script`, `terminal_output`, `csrf_ok`; constants `PATH`, `MAX_FILES`, `EXPIRY`. Routes: `/api/auth/{me,login,logout}`, `/api/health`, `/api/version`, `/api/languages`, `/api/run`, `/api/terminal`, `/api/snippets`, `/api/snippets/{id}` (GET, DELETE). |

### limits-fuel: `src/limits/*`, `src/fuel/*`

| Module | Ports | Public API (status) |
| --- | --- | --- |
| `limits/mod.rs` | `limits/index.ts` | `State {rates, slots, abuse}`. `idle_limit_ms(app, ws)` gives a project's idle limit (with hosted plans). `middleware` is the global onRequest/onSend hooks (done). `router` serves `GET/DELETE /api/workspaces/{id}/queue` and `GET /api/limits` (done). `init` starts the timers (done). |
| `limits/config.rs` | `limits/config.ts` | `LIMITS` (`Limits`, `Rates`, `Rate`, `Turnstile`), all `LIMIT_*` vars (done). |
| `limits/identity.rs` | `limits/identity.ts` | `Visitor`, `visitor_from`, `visitor_of`, `remote_of`, `ip_key`, `ip_key_with`, `in_cidr`, `is_ipv4/6`, `normalize_ip` (done). |
| `limits/ratelimit.rs` | `limits/ratelimit.ts` | `RouteClass` and `classify` (route classes); `Buckets` (token buckets); `Runs` and `RunGuard` (runs in flight); `Creates` and `CreateGuard` (serialized creates); `RateState` (done). |
| `limits/store.rs` | `limits/store.ts` | Tables, `Owner`, `Ban` and `Flag`, plus `record_owner`, `owner_of`, `owned_count`, `forget_deleted`, `list_bans`, `ban_for`, `add_ban`, `remove_ban`, `add_flag`, `last_flag_of`, `flag_count_since`, `list_flags` (done). |
| `limits/turnstile.rs` | `limits/turnstile.ts` | `verify_turnstile(http, token, ip) -> Option<error>` (done). |
| `limits/slots.rs` | `limits/slots.ts` | Running slots and the start queue: `SlotState`, `Slots`, `QueueInfo`, `Slot`, `QueueFull`, `running_now`, `mem_available_mb`, `has_room`, `idle_limit_ms`, `visitor_load`, `queue_info`, `request_slot`, `can_start`, `is_starting`, `leave_queue`, `released`, `dispatch`, `tick`, `snapshot` (mostly todo; `can_start` and `released` return early with workspaces off). |
| `limits/abuse.rs` | `limits/abuse.ts` | Usage samples, heat, flags and cooldowns: `AbuseState`, `Sample`, `Heat`, `usage_of`, `heat_of`, `cooldown` (done); `sample`, `flag`, `after_start` (todo). |
| `limits/admin.rs` | `limits/admin.ts` | The admin listener used by `scripts/rv-admin.sh`: `ago` (done); `table`, `handle`, `start_admin_server` (todo). |
| `fuel/mod.rs` | `fuel/index.ts` | `State {config, ledger}` (off unless `FUEL_TOPUPS`/`HOSTED_PLANS`; a bad setting logs `hosted plans stay off: ...`). `router(app)` is empty when off and registers all 13 routes when on (handlers todo). `init(app)` installs the `Hosted` impl and starts the timers (todo; a no-op when off). Also `refuse(headers, status, msg)` (an HTML or JSON refusal), `RUN_MEMORY_MB`, `START_MIN_MILLI`, `SWEEP_MS`, `PLAN_SWEEP_MS`. |
| `fuel/config.rs` | `fuel/config.ts` | `FuelConfig`, `fuel_config(env)`, `from_env()` (done). |
| `fuel/plans.rs` | `fuel/plans.ts` | `PlanId`, `Tier`, `Size`, `SIZES`, `size_by_id`, `Plan`, `Period`, `plan(t)` (`PLANS[t]`), `is_paid`, `rank`, `sizes_for`, `effective_size`, `DEFAULT_SIZE`, `add_month`, `DAY_MS`, `RENEW_WINDOW_MS`, `GRACE_MS`, `utc_day`, `next_utc_midnight`, `Usage`, `fuel_milli` (done). |
| `fuel/session.rs` | `fuel/session.ts` | `Cookies` (`new(secret, secure)`, `set`, `clear`, `get`), `SESSION` (`rv_account`), `LOGIN` (`rv_fuel_login`), `SESSION_S` (done). |
| `fuel/ledger.rs` | `fuel/ledger.ts` | `Ledger` over `Store` (all `fuel_*` tables), plus `Order`, `Account`, `UsageRow`, `Balances`, `PeriodInfo`, `Burned`, `ProjectRow`, `AccountProject`, `OrderExtra`, `OrderStatus`, `OrderKind`, `OrderPurpose`, `MILLI` (todo). |
| `fuel/kmerhosting.rs` | `fuel/kmerhosting.ts` | `KmerHostingApi` trait (`account`, `create_charge`, `get_charge`), `KmerHosting` (the real client), `Charge`, `ChargeStatus`, `KhUser`, `KmerHostingError` (todo). |
| `fuel/meter.rs` | `fuel/meter.ts` | `MeterSource` trait, `ContainerReading`, `HostNet`, `Meter` (`tick`, `preview_bytes`), `Tick`, `AccountOf` (todo). |
| `fuel/topup.rs` | `fuel/topup.ts` | `Topups` (`start`, `check`, `settle`, `sweep`), `OrderSpec`, `Unavailable` (todo). |
| `fuel/page.rs`, `fuel/layout.rs` | `fuel/page.ts`, `fuel/layout.ts` | `View`, `ViewProject`, `page(view)`; `layout(title, body)`, `csp(form_target)`, `esc` (todo; `esc` is done). |

### workspace: `src/workspace/*`

| Module | Ports | Public API (status) |
| --- | --- | --- |
| `workspace/mod.rs` | (none) | `State {docker, runtime, terminals}`. It creates the `workspaces`, `preview_cookies` and `workspace_dev` tables, and re-exports `router`, `guard_database_routes` and `workspace_upgrade`. |
| `workspace/config.rs` | `workspace/config.ts` | `WS` (`WsConfig`, all `WS_*` vars); naming helpers `container_name`, `network_name`, `bridge_name`, `owned`; networks `subnet` / `Subnet`, `NET_COUNT`, `SERVICES`, `service_offset`; previews `preview_url`, `parse_preview_host`, `preview_origins`; `hostname` (done). |
| `workspace/docker.rs` | `workspace/docker.ts` | `Docker`, `DockerError`, `DockerReply`, `ExecStream`, `ExecOutput`, `demux`, `filters`, `DEFAULT_TIMEOUT`, `OK` (done). |
| `workspace/runtime.rs` | `workspace/runtime.ts` | `RuntimeError` (`Busy`, `FuelEmpty`, `Docker`, `Other`), `RuntimeState`, `WorkspaceRow`. Lifecycle: `start`, `stop`, `restart`, `destroy`, `running`, `is_running`, `create_files`, `sweep_orphans`, `workspace_network` (todo). Done: `get_workspace`, `touch`, `last_activity`, `spec_of`, `service_ip`, `relay_address`, `bind_address`, `init_workspaces` (returns early when off), `dir`, `project_dir`. |
| `workspace/routes.rs` | `workspace/routes.ts` | `router(app)`: only `/api/workspaces/templates` when off, every route with its rate limits when on (handlers todo). `guard_database_routes` and `workspace_upgrade` (done). Also `fail`, `fs_fail`, `token_of`, `is_id`, `EXPIRY`, `MAX_LIFE_MS`, `FileQuery`. |
| `workspace/files.rs` | `workspace/files.ts` | `FsError`, `Entry`, `EntryType`, `Listing`, `FileContent`, `clean`, `list`, `read_file`, `write_file`, `make_dir`, `move_path`, `remove`, `zip_to`, and constants (todo). |
| `workspace/templates.rs` | `workspace/templates.ts` | `Template`, `TEMPLATES`, `template_file`, `available_templates`, `template_by_id` (done). |
| `workspace/devserver.rs` | `workspace/devserver.ts` | `DevSettings`, `DevStatus`, `DEV_LOG_COMMAND`, `default_command`, `dev_settings`, `save_dev_settings`, `forget_dev_settings`, `copy_dev_settings`, `dev_status`, `start_dev`, `stop_dev`, `on_start`, `init`; handlers `get_dev`, `put_dev`, `dev_action` (todo). |
| `workspace/terminal.rs` | `workspace/terminal.ts` | `Sessions`, `handle_terminal(app, id, req)` (the WebSocket), `drop_sessions`, and constants (todo). |
| `workspace/preview.rs` | `workspace/preview.ts` | `page(status, title, text)` (done), `start_preview_server(app, host, port)` (todo). |
| `workspace/cookies.rs` | `workspace/cookies.ts` | Preview cookie isolation: `known_names`, `remember_names`, `forget_names`, `forget_orphan_names`, `inbound_cookies`, `outbound_cookie`, and the cookie lists (todo). |

### databases: `src/db/*`

| Module | Ports | Public API (status) |
| --- | --- | --- |
| `db/mod.rs` | `db/index.ts` | `State {store: DbStore, clients}`, `set_workspace_files`, `files`; `delete_dbs`, `sweep_dbs`; re-exports `ensure_network`, `reconnect_running`, `start_dbs`, `stop_dbs` and `router`. |
| `db/store.rs` | `db/store.ts` | `DbStore` (`databases.db`) and `DbRecord` (done). |
| `db/errors.rs` | `db/errors.ts` | `DbError`, `fail`, `into_response`, `DbResult` (done). |
| `db/engines.rs` | `db/engines.ts` | `EngineId`, `ENGINES`, `EngineDef`, `def`, `LIMITS`, `MB`, `SQLITE_DIR`, `SQLITE_FILE`, `container_name`, `network_name` (done); `connection`, `env_vars`, `env_sh`, `dotenv_snippet`, `merge_dotenv` (todo). |
| `db/routes.rs` | `db/routes.ts` | `router`: all about 45 routes under `/api/ws/{id}/db` are registered (handlers todo). Also `MAX_IMPORT`. Parse bodies with `Parsers::default()` (no octet-stream in this scope). |
| `db/manager.rs` | `db/manager.ts` | Containers per project: `Status`, `is_ws_id` (done); `ensure_network`, `reachable`, `add_engine`, `remove_engine`, `start_dbs`, `stop_dbs`, `restart_engine`, `start_engine`, `stop_engine`, `forget`, `overview`, `usage`, `write_env`, `apply_dotenv`, `reconnect_running` (todo). |
| `db/docker.rs` | `db/docker.ts` | Container, network, volume, image, archive and exec helpers over `app.workspace.docker` (todo). |
| `db/disk.rs` | `db/disk.ts` | Capped data disks (`DiskMode`, `ensure`, `grow`, `release`, `destroy`, ...) (todo). |
| `db/clients.rs` | `db/clients.ts` | Pooled clients: `mysql_connection`, `pg_client`, `sqlite_open`, `mongo_client`, `redis_client`, `close_clients`, `ping`, `with_timeout` (todo). |
| `db/sql_session.rs`, `db/sql_ops.rs` | `db/sql.ts` and related | `Session` trait, `Dialect`, `SqlEngine`, `QueryResult`, `MAX_ROWS`; table and row operations (todo). |
| `db/mongo.rs`, `db/redis.rs` | `db/mongo.ts`, `db/redis.ts` | Engine panels (todo). |
| `db/commands.rs`, `db/mock.rs`, `db/samples.rs`, `db/tar.rs`, `db/files.rs` | same-named TS | Commands, mock data, sample datasets, tar import/export, the `WorkspaceFiles` trait (todo). |

## Cutover notes (not done in Phase 1)

- `scripts/auth.sh` runs `node dist/auth-cli.js`. It becomes `runverse-server auth-cli "$@"`.
- `scripts/languages.sh` runs `node dist/install.js`. It becomes `runverse-server install ...`.
- `docker-compose.yml` still builds `api/`. Switching it to `server/` happens at cutover. `server/Dockerfile` keeps the same
  port (3000), `RUNVERSE_VERSION`/`RUNVERSE_COMMIT`, uid 1000, `/data`, and busybox `wget` (used by `rv-admin.sh`).
- When `RUNVERSE_VERSION` is unset, `/api/version` falls back to the crate version (kept equal to `api/package.json`).
