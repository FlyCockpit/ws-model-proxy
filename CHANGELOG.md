# Changelog

Notable changes are recorded here in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
style. See [release notes](docs/release-notes/) for the 0.4.x history.

## [Unreleased]

### Changed

- 2FA TOTP `otpauth://` URIs now derive their issuer and label from the configured display name
  (`VITE_APP_NAME`, defaulting to `WS Model Proxy`, with colons stripped) and include a
  URL-encoded `image` parameter pointing to the deployment's `/pwa-512x512.png` icon; existing
  authenticator enrollments keep working without re-enrollment.
- MCP `tools/list` now advertises provider-portable input schemas, so Gemini (and every other
  model family) accepts the full tool list: nullable fields use `anyOf` with `null` instead of
  `type` arrays, literals are one-value string enums (`markStopped` and `cancel` are plain
  booleans), `portRange` is a two-port list, `pool_update.sidecars` is a compact field, and
  `providers_get` has no empty `properties`. Calls are still validated against the full
  contract, and a test lints the advertised list and tool names.
- Protocol adaptation to Anthropic Messages gives tool schemas declared as `parameters: {}` (or
  without `parameters`) the required root `type: "object"`, and a request adapted for a provider
  account on OpenAI's or Anthropic's own API whose tool name that API rejects (Anthropic:
  `[A-Za-z0-9_-]{1,128}`, OpenAI: 64 characters) now gets a 400 naming the tool instead of an
  opaque upstream error. Other providers, local runtimes and native requests still receive the
  names as sent.

## [1.1.1] - 2026-12-07

### Fixed

- Web toasts: long or multi-line messages now expand into a wrapped popover card under a short
  localized status heading instead of clipping on narrow phones; eager screen-reader live regions
  announce each toast once without duplicate decorative SVG labels.
- `wsmp` (Unix/macOS): local relay control messages are now newline-framed (while staying
  compatible with EOF-framed peers), eliminating a macOS `shutdown(SHUT_WR)` EOF wakeup race that
  could stall local control requests.
- `wsmp` (Windows): child process trees now use a completion-port-free anonymous Windows Job Object,
  so root process exits are observed immediately while descendants stay owned by the job and
  long-lived sessions do not accumulate undrained kernel notifications.
- Docker: pre-create `/var/lib/wmp/media` owned by `node:node` in the container image so fresh
  named volumes mounted for `MEDIA_STORAGE=local` are writable without manual `chown`.

### Changed

- Added [Deploying WS Model Proxy](docs/deploy.md) covering the published GHCR image, minimal
  Compose stack, optional local media/backup storage, and one-click Dokploy setup.
- Pinned released CLI `1.1.0` in the update-channel compatibility matrix.
- Dependency updates within existing version ranges, including `@aws-sdk/client-s3` 3.1180.0,
  `lucide-react` 1.84.0, `recharts` 3.11.3, and `rate-limiter-flexible` 11.6.2.

## [1.1.0] - 2026-12-06

### Added

- Served-model reasoning level overrides, model-list advertisement, and pool level routing:
  `runtimes.models.setCapabilities`, MCP `runtime_update`'s `modelCapabilities`, and the runtime
  Capabilities sheet accept a `reasoningConfig` override for all surfaces or per protocol surface
  (`openaiChatCompletions`, `openaiResponses`, `anthropicMessages`; requires `reasoning: true`;
  `null` clears back to node-declared). `/v1/models` advertises `reasoning_levels` (in canonical
  order) and `default_reasoning_level` (plus under `capabilities`) for single models, pools (union
  of active members' levels; default only when every active member shares it), and aliases. Pool
  routing filters out members that cannot serve a requested reasoning level before normal affinity,
  metrics, and limits ordering, returning `400 unsupported_capability` when none can serve it.
- Older nodes stay updatable from the dashboard after a server relay upgrade.
  Nodes shows **Needs update**; choose **Update** to restore full access.
- `wsmp status` explains update-only access and how to update the node.
- A released-CLI compatibility test checks dashboard updates, rollback and checksum
  refusal against current and simulated newer servers.
- Cockpit Code model-API login: browser and device approval with pool and expiry
  choices, Connected apps with confirmed revocation, and an admin Device login
  switch. Approval identifies the self-reported machine and model-only access.
  Model-login discovery, token lifetimes and security are documented in
  [Model API login](docs/model-api-login.md). The `/device` page calls the device flow
  "login with a code" and the computer a "machine", matching the app's vocabulary.
- OAuth revocation (RFC 7009) answers `200` for an unknown token or another client's token after
  authenticating the client; a token is never revoked through another client's id.

### Changed

- OAuth requests that repeat a protocol parameter (`client_id`, `scope`, `resource`, …) or pad
  one with spaces are refused with `invalid_request`, and an authorize or device request must
  name exactly one resource. MCP refresh tokens issued before this release with more than one
  resource (an unusual shape) are refused once with `invalid_grant`: those MCP clients log in
  again.
- Dependency updates within their existing version ranges, including Hono 4.13.23, oRPC 1.16.7,
  Vite 8.4.0, `@tanstack/react-start` 1.170.0, `rustls` 0.23.48, and `ureq` 3.6.0, and removed
  the expired `cross-spawn@7.1.2` `minimumReleaseAgeExclude` entry.

### Fixed

- State-machine hardening across server, CLI, and web UI:
  - Pools with `ownHardwareOnly` enabled now exclude existing contributed members across routing,
    admission, waiters, warm-protection, cache affinity, and DB constraints, and restore routing
    when disabled.
  - Global forced 2FA (`forceTwoFactor`) is now enforced consistently across OAuth authorize,
    device login, MCP consent, model API, media, and UI flows.
  - Lowering node trust (`Full -> Relay`) and revoking node credentials now take effect promptly
    on live relay connections (closing revoked sockets and stopping full-control operations while
    keeping relay proxy traffic working at Relay trust).
  - Media uploads now use an explicit `PUBLISHING` / `LIVE` / `DELETING` lifecycle with atomic
    dedup renewal, expiry enforcement, and orphan cleanup.
  - Additional auth/MCP/session/impersonation/ban revocation fixes, server routing/operator/proxy
    guards, CLI self-update/service/daemon/terminal recovery hardening, and web UI dialog,
    reasoning-override, and terminal state fixes.

### Security

- Prefer hybrid post-quantum key exchange (X25519MLKEM768) for TLS. The `wsmp` CLI now uses
  rustls's non-FIPS `aws-lc-rs` crypto provider with `prefer-post-quantum` instead of `ring` across
  all outbound TLS connections (relay WebSocket, enrollment, self-update, upstream HTTP, and local
  engine probes), offering `X25519MLKEM768` first with classical fallback (`X25519`, `secp256r1`,
  `secp384r1`).
- Update the Better Auth family (`better-auth`, `@better-auth/oauth-provider`, `@better-auth/mcp`,
  `@better-auth/cimd`) from `1.7.18` to `1.7.29` (with `better-call` `1.4.6`), bringing in upstream's
  cross-client refresh-family revocation fix alongside wsmp's cross-client revoke guard as defense
  in depth, plus upstream OAuth, DPoP, CIMD, session, and two-factor hardening.
- The CLI's keyed file ETags use the maintained `hmac` crate (HMAC-SHA256, already in the lockfile
  through `hkdf`) instead of a hand-written HMAC. ETags stay byte-identical, so ETags held by
  clients stay valid. The CLI compares a presented ETag with the current one in constant time
  (`expectedEtag`, `ifNoneMatch` and the pre-commit re-checks).

## [1.0.1] - 2026-12-03

### Added

- Commands queued for you: multi-line commands are put into the terminal as one bracketed paste
  when its shell supports it, and never run on their own. Otherwise the terminal says why and has
  a Copy button. Every queued command, recently closed ones included, has a Copy button.

### Fixed

- `wsmp service install` no longer adds `network-online.target` to the systemd user unit: the
  user manager has no such target, so it did nothing.
- The service prompt and the enrollment page no longer promise a start at boot everywhere: it
  does on Linux with lingering on; on macOS and Windows the service starts when you log in.
- `wsmp service uninstall` stops and unloads the service first, and stops with the error instead
  of deleting the files anyway. It also removes the update rollback job it used to leave behind.
- `wsmp service status` and `wsmp status` say when the binary the service runs is missing or not
  executable, and `service status` then exits non-zero. `wsmp status` shows the service on macOS and
  Windows too.
- macOS: the relay service writes a rotating `relay.log` (10 MiB, 4 older files); the launchd logs
  that grew forever now hold only crash output and are rolled over at start.
- macOS: `wsmp service install` works over SSH with no desktop session (in the `user/<uid>`
  launchd domain), where it used to fail.
- Run on a node with browser terminals off no longer opens a refused terminal tab and marks the
  command as run: the command stays waiting, and the page says how to turn browser terminals on.
- A long toast no longer shows its text twice with the second copy cut off.
- A queued command shows one note in its terminal, and after Dismiss it stays gone. Once the note says
  safe paste was not confirmed, the command is never typed later, so your own paste of it cannot run
  twice. On such a shell the note warns that pasted lines run at once, and the Run hint no longer
  promises a safe paste there.

### Security

- Update cross-spawn to 7.1.2 for GHSA-ghv9-86vm-4v8m (Windows only; the image runs on Linux)
  and the web build's glob to 14.0.6 for GHSA-qxr8-q827-836c.
- `wsmp` moves sha2 to 0.11.3 and pin-project-lite to 0.2.19, off yanked releases.

### Changed

- Dependency updates within their existing version ranges, among them Hono 4.13.22 and oRPC
  1.16.6.
- The Release workflow has a `dry_run` input: it runs every check and builds every CLI target
  and container platform, but publishes, tags and attests nothing
  ([releasing](apps/cli/docs/releasing.md#dry-run)).

## [1.0.0] - 2026-11-30

### Breaking

- `WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY=false` now also refuses existing agent tokens without an
  expiry, not only new ones. An operator who runs with the flag off loses those tokens' access
  on upgrade: `/mcp` answers 401 with `mcp_pat_no_expiry_blocked`, node command and file
  access stops, and running commands they started are ended. The tokens are kept, listed
  as **Blocked by policy** in Access → Agents, and work again when the flag is turned back on.
  Dated tokens, API keys and OAuth connections are unaffected. See
  [UPGRADING.md](UPGRADING.md#agent-access).
- Automatic migration/pre-drop backups now default off (`BACKUP_ENABLED=false`).
  Existing deployments relying on a mounted `/backups` volume or S3 settings must
  set `BACKUP_ENABLED=true` on the app and migration jobs to retain that behavior.
  Migrations and readiness work without backups; startup logs how to opt in.
  With `BACKUP_ENABLED=true`, a missing destination (no writable `/backups` mount and
  no `BACKUP_S3_BUCKET`) now stops the migration (`no backup destination`) instead of
  warning and migrating; a scheduled deletion is skipped for that run. Every container
  that migrates (`MIGRATE_ON_START=true` or the `migrate` command) checks this once at
  start, so a missing destination or invalid `BACKUP_S3_*` settings stop the start even
  when nothing is pending; `BACKUP_ENABLED` accepts only `true` or `false`. With backups
  off but a destination configured, the start logs a warning.
  `compose.yaml` needs only the app and Postgres; `compose.backups.yaml` adds
  backup storage and the optional daily service (`BACKUP_SCHEDULE=daily`).

- Server and wsmp use relay protocol 4.0 / `ws-model-proxy.relay.v4` only. 0.4.x CLIs are
  refused with an upgrade message; all compatibility paths for 0.4.x and earlier are removed.
  Upgrade the server, then each node with `wsmp update` (or Homebrew / the installer); see
  [UPGRADING.md](UPGRADING.md).
- A released 0.4.x CLI now actually receives the HTTP 426 upgrade body (it was dropped by the
  websocket adapter before), so it prints its upgrade message and stops with exit code 5.
- Building wsmp requires Rust 1.89 or newer.
- The default branch is `main`.
- The schema ships as committed Prisma migrations applied by the container's migration runner
  (`MIGRATE_ON_START`, default true for the server; image command `migrate`). `prisma db push`,
  `pnpm db:push` / `db:push:dangerous` and the directly applied `schema-hardening.sql` are
  removed. `APPLY_SCHEMA` is a deprecated alias during 1.x (`off` → false, `safe` → true,
  `dangerous` refused). A 0.4.3 database is adopted automatically when its schema matches
  0.4.3 exactly; see [UPGRADING.md](UPGRADING.md#database).
- `mcp:write` was removed. New authorization, token and registration requests
  naming it get `invalid_scope`; request `mcp:read` plus the needed fine scopes.
  Stored client, consent, token, resource and pending-authorization scopes are
  converted to read plus all six fine scopes; grants retain their effective
  access. Live pre-upgrade JWTs carrying it get 401 `invalid_token` and must
  refresh once (or sign in again) to continue with the same access.

### Security

- With SMTP configured, `POST /api/auth/sign-up/email` no longer tells whether an address already
  has an account: every successful sign-up answers `{"token":null,"user":null}`, a refusal during
  account creation (for example an invite link whose claim is in use) answers the same and
  releases any invite claim it made, a requested slug another account holds gets the same 422 for
  every address, and a NUL byte in a stored field the same 400. Verification mail is sent in the
  background, so a slow or failing SMTP server no longer shows in the sign-up or resend response.

- The backup writer key (`BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY`) is held
  only while the migration runner and its backups run: the entrypoint unsets it before it
  `exec`s the server, so the server's environment and `/proc/1/environ` no longer carry it.
  The one-shot `backup`, `backup-schedule`, `restore` and `restore-drill` commands keep it.

- Agents act only on their own user's allowed nodes, including runtime placement and model
  tests through shared pools. Sharing a pool or runtime definition does not delegate nodes.
- Allowlisted agents' counts and traffic exclude their own disallowed nodes,
  including entire instances bound to one or with a rank or reservation there,
  and every request such an instance served. Removing or
  withdrawing a member backed by the caller's runtime, or deleting its pool,
  is refused when that runtime is bound to or running on a disallowed node.
  Runtime deletion also requires its nodes to be allowed.
- Agent host access (commands and files) has the wsmp daemon OS user's
  permissions, including reading its node credential and identity key, editing
  wsmp settings, and starting processes that survive cancellation. It is off
  until a person enables Full control locally; people can lower trust from the
  dashboard at any time. File forbidden paths and output masking are guard
  rails, not a sandbox. No isolation mode exists.
- Narrowing scopes or allowed nodes aborts all in-flight MCP calls, including reads, and
  cancels command and file work that is no longer allowed.
- `wsmp service install` warns about each directory on the pinned service `PATH` that another
  account can write (group-writable or owned by another account), with the reason and how to
  tighten it; such directories stay on the `PATH` so engines are still found. World-writable
  directories are still left off.
- Update Better Auth to 1.7.18 for GHSA-fvxx-76fc-893x and GHSA-9hm7-xhfp-cx58.
- Update Hono to 4.13.21 for GHSA-39q9-qp46-w8xg (`bodyLimit()` memory exhaustion on chunked bodies) and apply dependency overrides for vulnerable transitive packages.
- Update Vite to 8.3.8 (Rolldown 1.2.19) for GHSA-p4f5-76q4-ffq7, which affects the network-exposed dev server only.
- The app image is pinned to Node.js 26.13.1 (the 2026-11 security release) by digest.
- Forced two-factor enrollment now also applies to media upload and signing and to the pool member test.
- A sign-in racing an account ban or archival can no longer keep a session.
- The relay refuses redirects that leave the server's host or downgrade TLS, so the node credential is never sent elsewhere, and connecting has a deadline.

### Added

- Agent scopes (`read`, `pools`, `runtimes`, `nodes:manage`, `commands`, `files`,
  `models:test`) and owned-node allowlists, editable for tokens and OAuth connections in
  Access → Agents. OAuth requires `mcp:read` and accepts matching fine
  `mcp:<scope>` permissions. Discovery and the `/mcp` challenge list read plus
  all six fine scopes; DCR registers exactly the requested scopes (all of them when
  `scope` is omitted).
- `WMP_AGENT_TOKEN_MAX_LIFETIME_DAYS` caps newly minted expiring agent tokens (default 90,
  integer 1–3650). No-expiry tokens remain allowed by default; existing tokens are unchanged.
- Live node updates through a dashboard event stream.
- Declared tool and reasoning capabilities for served models and pool routing.
- Shell and execution mode in node command results (`ranWith`).
- Homebrew version checks before installing, with an explicit "Install anyway" choice.
- Terminal touch scrolling, tab and node rearrangement, and public contribution templates.
- Migration tooling from the template: `pnpm db:migrate` / `db:migrate:apply` /
  `db:migrate:rebase` / `db:reset:local` / `db:worktree`, the CI migration checks
  (`pnpm db:check-migrations`), and the `backup`, `restore`, `restore-drill`,
  `backup-schedule` and `hold-deletions` image commands with a pre-migration `pg_dump` into
  a `/backups` volume and/or an S3-compatible bucket (`BACKUP_S3_*`, `@aws-sdk/client-s3`
  bundled in the image).
- `restore` exit statuses for automation:
  - **0**: the restore committed. A signal that arrives once the restore session has confirmed
    the COMMIT still gives 0, with `Restore completed; then interrupted by <signal>`, even
    before the session has exited.
  - **3**: it refused or was cancelled before changing anything. That covers a usage error, a
    preview, a failed check or pre-restore snapshot, Ctrl-C or Ctrl-D at its prompt, and a stop
    signal before the restore transaction started. It also covers an archive with large objects
    (BLOB entries), which pg_restore would commit in their own transaction, and a `psql` that
    cannot be started.
  - **4**: `ROLLED BACK`. The restore transaction started and provably did not commit, so the
    target is unchanged: COMMIT was never sent (a failure, or a stop signal, before it), `psql`
    stopped on an SQL error (`ON_ERROR_STOP`) before confirming it, or the server reports the
    transaction aborted (`pg_xact_status`, PostgreSQL 13 or newer).
  - **1, or 129/130/143 on a signal after COMMIT was sent**: the outcome is uncertain (COMMIT
    was sent, not confirmed, and the server could not say). A session that confirmed the COMMIT
    and then exited with an error also gives 1, and says the database is restored but the
    session did not end cleanly; keep the app stopped and check it, as after any other 1.
    Treat 0, 3 and 4 as definite.
- The Compose helper (`scripts/backup/host.sh`, copied out as `app-db.sh`) wraps `list`,
  `backup`, `restore`, `drill` and `hold-deletions`.
  - `restore` asks "Stop the app and continue?" first. Answering no, Ctrl-D, or Ctrl-C (or a
    TERM or HUP signal) while it waits exits 3 with nothing stopped, also under `| tee`. A signal
    after that prompt exits 129/130/143 and starts the app again if the restore was not invoked.
  - It prompts as long as stdin is a terminal, so `restore | tee restore.log` works.
  - It starts the app again after exit 0, 3 or 4 (rolled back, database unchanged), even if
    `tee` was killed by Ctrl-C.
  - After any other exit of the invoked restore it keeps the app stopped and prints the
    `docker start` command; a failure or signal before the restore was invoked starts it again.
  - It finds the app as the Compose service `app` of the shipped `compose.yaml` (with or
    without `compose.backups.yaml`).
  - It needs exactly one `app` container and exactly one `postgres` container (running or
    stopped) in the project. With none, or with several (a scaled-up replica, a leftover
    `docker compose run` container), every command stops with exit 1 before touching anything,
    lists the extra ones, and asks you to remove them.
  - It runs the app container's exact image (its image ID, never the tag). When a redeploy
    has dropped that image while the app still runs it, every command stops with exit 1
    before touching anything and prints the fix:
    `cd <dir> && docker compose -p <project> [--env-file <file>] -f <file>… up -d --no-build --force-recreate app`,
    with the `-f` and `--env-file` files the deploy used (from the container's Compose labels).
- The daily `backup` service's healthcheck (`node scripts/backup/schedule.mjs health`, used by
  `compose.backups.yaml`): with `BACKUP_SCHEDULE=daily` it is unhealthy when the last run
  failed, the last success is more than 26 hours old, nothing has succeeded an hour after the
  service started, the schedule settings are invalid, or its status file is missing or
  invalid (the scheduler is not running or cannot write it). With backups off it is always
  healthy.
- `compose.yaml` passes the optional `SMTP_*` settings and
  `WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS` from the env file to the app, and
  `compose.backups.yaml` passes `BACKUP_S3_*` to the app and the backup service. An empty
  value counts as unset (email needs `SMTP_HOST`, the S3 copy `BACKUP_S3_BUCKET`); an unset or
  empty `BACKUP_S3_PREFIX` becomes the default `database`.
- `GET /ready` reports the build's `commit`: `BUILD_VERSION` when it is a full 40-hex git SHA,
  otherwise `null`.
- `TEST_CONTAINER_PREFIX` (or `--container-prefix <name>`) names every container, network and
  image of the Docker test harnesses (`test:pg`, `backup:test`, `db:test-migrations`,
  `db:test-adopt-released`); an invalid prefix is an error. See [CONTRIBUTING.md](CONTRIBUTING.md#docker-test-harnesses).

### Fixed

- Linux: `wsmp service install` turns on systemd lingering for your account when it is off
  (`loginctl enable-linger`, as you, no password prompt), so the node starts at boot and keeps
  running after logout; if logind refuses, it prints the exact `sudo loginctl enable-linger
  <user>` command. `wsmp status` (text, and a `service` object in `--json`) and `wsmp service
  status` warn while an installed user service has lingering off.
- The service unit (and the macOS wrapper) no longer pins `PATH` directories that end with the
  installing shell or login session: `/run/user/<uid>/...` (including fnm's
  `fnm_multishells/<id>`), `/tmp`, `/var/tmp` and macOS's per-user `$TMPDIR`. fnm's per-shell
  directory is replaced by fnm's default version when it has one.
- Linux: `wsmp service install` run as root refuses before writing anything, instead of failing
  with `Failed to connect to user scope bus`, and prints the commands that set wsmp up under an
  ordinary account (`useradd`, `loginctl enable-linger`, `su -`, then the installer and `wsmp
  login`). `wsmp login` as root refuses the same way before it enrolls when it would install or
  offer the service (`--service`, `--yes`, or a terminal); with `--no-service` root may still
  enroll for a foreground `wsmp run`. An existing root service keeps running and
  updating. A user install whose `systemctl --user` reaches no user manager now refuses before the
  unit is written, with the `sudo loginctl enable-linger <user>` fix; a shell from `su -` or
  `sudo -iu` (no `XDG_RUNTIME_DIR`) now reaches the user manager at `/run/user/<uid>`.

- Unified nodes report OS total RAM separately from GPU-addressable memory, fixing AMD APUs
  showing about half their RAM. Placement caps unified-GPU VRAM and `unified` model entries
  by both RAM and shared accelerator memory; RAM-only claims cannot use a detected AMD APU's
  BIOS carve-out. Restarts, reservations and profile preview/apply use the same budgets.
  Apple's RAM figure shows physical memory while its wired limit caps GPU-side memory.
  On unified nodes GPU-side memory is capped by the effective `acceleratorMemoryGb`, not a
  declared `memoryGb`; an `acceleratorMemoryGb` declared earlier (display-only before) is now a
  real cap. `wsmp hardware` shows both totals and AMD TTM tuning guidance.

- An unusable command working directory returns `bad_cwd` (`BAD_REQUEST`),
  with directory guidance, instead of `node_offline`.
- Windows: the relay and update dead-man scheduled tasks are named after the account SID
  (`wsmp-relay-<SID>`, `wsmp-update-deadman-<SID>`) instead of `USERNAME`, so two accounts with
  the same user name in different domains no longer collide. `wsmp service install`,
  `wsmp update` and `wsmp service uninstall` replace or remove the account's own 0.4.x task;
  another account's task with the old name is never touched.
- Reconnecting a node after lowering its trust to Relay only.
- MCP refusal text, transport error codes, schema digests and command timestamps.
- Update rollback, recovery, confirmation, service restart and command timeout handling.
- Forcing an update waiting for idle now preserves the requested build.
- Nodes left marked online after a server crash now show as offline once their heartbeat is
  stale, and agents can delete them.
- wsmp notices a silently dead relay connection (no frames for about a minute, or no
  `hello.ok` within 60 s) and reconnects; update confirmation and the update-ack lock no
  longer block the relay loop; large command output no longer starves control frames.
- Admins can stop impersonating again (the admin gate refused the target's session).
- `/v1/audio/translations`, `/v1/audio/speech` and `/v1/responses/count_tokens` respect
  the instance's configured concurrency like the other endpoints; waiting requests no
  longer wake each other in a loop.
- A failed background database query can no longer stop the server (capacity maintenance
  and node disconnect handling).
- Overlapping or stale node sessions no longer drop or requeue the current session's work;
  a command whose final status failed to save is recovered instead of staying "running".
- Media uploads racing expiry keep their bytes, failed deletions are retried instead of
  orphaning files, and failed uploads no longer leave temporary files behind.
- Large provider and local error responses are read within their size limits.
- wsmp: Windows `secret set` hides input, the Windows config lock works, service install
  reports a failed restart, `service restart` on macOS recovers an unloaded agent, and huge
  directories no longer exhaust memory when listed.
- Web: signed-out pages no longer overflow on phones, the account menu no longer reopens
  after switching accounts, a dropped file no longer navigates away, and pages get a
  localized 404, a skip link and 44px touch targets.
- A browser that left while its live-update stream was being admitted no longer holds a
  stream slot; terminal open and attach re-check the force-2FA policy; reordering terminals
  before the saved layout loads no longer wipes the saved order.
- Dialog and sheet close buttons have a 44px touch target and a translated label.
- A missing file under `/assets/` (a chunk from an older build, a typo) is now a plain,
  uncached `404 Not Found`. It used to redirect to `/<locale>/assets/…` and render the app's
  HTML 404 page, which browsers reported as a MIME-type error.
- A restore that cannot start `psql` for its lock session now names the cause in its refusal
  (`could not open the lock session: spawn psql ENOENT`) instead of "no reply from the
  database". `app-db.sh` with no arguments prints its help when sourced too, and a one-line
  usage when piped into `bash -s` (it used to print a `sed` error there).

### Changed

- The container now runs [tini](https://github.com/krallin/tini) as PID 1. The entrypoint stays
  PID 1 through backup checks and migrations, then unsets every `BACKUP_S3_*` variable and execs
  `tini -- <CMD>`, so neither `/proc/1/environ` nor the server's environment holds the backup
  writer keys. tini forwards signals, reaps orphaned processes and passes the server's exit
  status through. The one-shot `backup`, `backup-schedule`, `restore` and `restore-drill`
  commands also run under tini and keep their backup credentials; `migrate` stays supervised by
  the entrypoint. A custom entrypoint override must keep this order (see
  [UPGRADING.md](UPGRADING.md#configuration)).
- A stop signal (`docker stop`, Ctrl-C or HUP) during the backup startup check or migrations
  ends that step, also when it lands while the step is starting: the entrypoint repeats TERM to
  the step until it is gone, never starts the CMD, and exits with the signal's status (143, 130
  or 129).
- Existing agent credentials migrate automatically: `READ` becomes `read`, `FULL` becomes
  every scope, and both retain all-owned-node access. No user action is needed.
- Node.js 26.13.1, pnpm 12.18.0, cargo-dist 0.34.0 and refreshed dependencies and action pins.
- Linux releases add static musl builds. `/install.sh` still installs the glibc build on glibc 2.34 or newer (it resolves mDNS `*.local` names; static musl cannot) and the musl build on Alpine and older glibc, which previously built from source. Updates keep each node on its flavour. The release and CLI CI check the glibc builds' 2.34 floor.
- OCI image metadata identifies the MIT license and FlyCockpit LLC.
- Public documentation replaces internal contracts and field reports.
- The iOS home-screen icon (Apple touch icon) is the new FlyCockpit app tile.

See the [1.0.0 release notes](docs/release-notes/1.0.0.md) for details and deployment notes.
