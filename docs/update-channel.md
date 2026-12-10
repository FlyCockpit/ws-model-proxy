# Update channel v1

A server upgrade keeps already-enrolled nodes speaking relay 4.0 or later updatable
from **Nodes → Update**. An older node connects with update-only access and shows
**Needs update**. Update that node before using models, terminals, files or commands.
Nodes speaking the current relay keep full access. A newer node still needs a server
upgrade; a node older than relay 4.0 must be updated locally with `wsmp update`.

This channel is a permanent subset of relay 4.0. The normative JSON examples are
[the shared fixtures](../apps/cli/tests/fixtures/update-channel-v1/). Existing fixture
bytes are frozen at v1.0.0; additions may demonstrate optional extensions. The
[frozen schemas](../apps/server/src/relay/update-channel/v1.ts) define every field,
type, bound, enum and cross-field constraint. They import nothing from the current
relay schemas, and their JSON Schema hashes are pinned in a test, so a later protocol
change cannot alter them by accident. The [Rust types](../apps/cli/src/wire/protocol/frames.rs) mirror it.

## Handshake

The node upgrades `/api/cli/ws` using its bearer credential and its own WebSocket
subprotocol. A server accepts its current subprotocol and update-channel subprotocols
from `ws-model-proxy.relay.v4` through its current major, and echoes the accepted
offered token. A newer server must still echo v4 to a released 1.0.x CLI.

Credential checks, node binding and identity verification are the same as for full
access. The server sends `hello.challenge`. The node signs the unchanged statement
`lp16("wsmp-relay-hello-v1") ‖ nonce(16) ‖ lp16(nodeSlug) ‖ lp16(origin)` with its
P-256 identity key (`lp16` is a two-byte big-endian UTF-8 byte length followed by
the bytes), then sends `hello`.

Protocol versions compare as **numeric major.minor**, not strings: `4.10 > 4.2`.
Equal versions get full access. An older version at least 4.0 gets update-only access.
A newer version is refused with `upgrade_server`; a version below 4.0 is refused
with `upgrade_cli`. Leading-zero versions (for example `04.0` or `4.00`) are
wire-valid in the frozen v1 schemas, but never negotiate access: they are refused
with `upgrade_cli`. Malformed versions cannot negotiate access. Release/build
versions are separate: update offers use SemVer precedence, ignoring build metadata.

An update-only reply is exactly this shape (IDs are examples):

```json
{
  "type": "hello.ok",
  "id": "h-1",
  "protocolVersion": "4.0",
  "nodeId": "nd5q6w7e8r9t0y1u2i3o4p5a6",
  "definitionSync": "none",
  "access": "update_only",
  "serverProtocolVersion": "5.0"
}
```

`protocolVersion` is the node's version. The optional `access` and
`serverProtocolVersion` appear together, only in update-only sessions. Full replies
omit both. Released 1.0.x CLIs ignore these new fields and stay connected.
Unknown access values mean update-only to a CLI that does not know them.

## Frozen frames and shapes

The notation below uses `?` for an optional field, `|` for alternatives, and the
literal `type` discriminator. It describes JSON objects, not additional wire syntax.
The linked schemas and fixtures are normative for bounds and nested types.

| Direction | Shape |
| --- | --- |
| Server → node | `{type:"hello.challenge", nonce:string, origin:string}` |
| Server → node | `{type:"hello.ok", id:string, protocolVersion:string, nodeId:string, definitionSync:"expect"|"none", access?:"update_only", serverProtocolVersion?:string}` |
| Server → node | `{type:"protocol.error", failure:"protocol_error", code:string, message:string, supportedVersions:string[], requestId?:string}` |
| Server → node | `{type:"heartbeat.pong", id:string, receivedAt:string}` |
| Server → node | `{type:"trust.lower", id:string, requestedAt:string}` |
| Server → node | `{type:"agent.update", updateId:string, version:string, artifactUrl:string, sha256:string, signature:string|null, force:boolean, rollbackAfterSecs:number}` |
| Server → node | `{type:"agent.update.ack", updateId:string}` |
| Node → server | `{type:"hello", id:string, protocolVersion:string, node:{slug, hostname?, version?, identityPublicKey, identitySignature, terminalPublicKey, terminalIdentity?, build, environment?, …}, trust, features:{selfUpdate, …}, …}` |
| Node → server | `{type:"heartbeat", id:string, sentAt?:string}` |
| Node → server | `{type:"agent.update.progress", updateId:string, phase:string, reason?:string, detail?:string, availableVersion?:string}` |
| Node → server | `{type:"node.state", trust, features:{selfUpdate, …}, …}` |

`trust` is `{value:"full"|"relay", frozen:boolean}`; frozen is true exactly for
relay trust. `build` is `{commit:string|null, installMethod:string, target:string}`.
`selfUpdate` is `{strategies:string[], instancesSurvive:boolean, remote:"allowed"|"off"}`.
Other hello and node.state fields sent by released nodes are tolerated and ignored
in update-only mode. They do not grant permission to perform work.

Relay IDs (`id` and optional `requestId`) are trimmed strings of 1–128 characters.
`nodeId` matches `[A-Za-z0-9_-]{1,64}`. Protocol versions match `\d{1,4}\.\d{1,4}`.
Update IDs and challenge nonces match `[A-Za-z0-9_-]{21}[AQgw]`: canonical unpadded
base64url for 16 bytes.
SHA-256 is 64 lowercase hex characters. `rollbackAfterSecs` is an integer from 30
through 600. Artifact URLs require HTTPS, with HTTP allowed only on loopback for
development/tests. Timestamp fields are ISO datetimes. Keys and signatures retain
their P-256 encodings and identity checks.

Progress phases are `refused`, `waiting_idle`, `downloading`, `verifying`, `armed`,
`swapped`, `restarting`, `confirmed`, `rolled_back`, and `failed`. `reason` appears
exactly for `refused` or `failed`; its enum is `not_owner_trust`, `opted_out`,
`source_build`, `unsupported_method`, `busy`, `signature_mismatch`,
`checksum_mismatch`, `download_failed`, `version_mismatch`, `already_current`,
`in_progress`, `internal`. `availableVersion` is meaningful only for a
`refused`/`version_mismatch` report. `detail` is at most 4000 Unicode scalar values.
`protocol.error.code` is one of `upgrade_cli`, `upgrade_server`, `identity_mismatch`,
`access_denied`, `malformed`, `internal`. Its `failure` is exactly `"protocol_error"`,
`message` has 1–1000 characters, and `supportedVersions` contains at most eight
protocol-version strings. Do not narrow these enums or bounds.

## Update-only behavior

The server handles only heartbeats, update progress, and the trust/self-update
parts of node.state after the authenticated hello. It silently drops other inbound
frame types: released nodes send inventories, metrics and runtime load without
being asked, and must remain connected. Its outbound gate permits only the seven
server-to-node frame types listed above. Every update-only outbound frame is
validated against the frozen v1 schemas, independently of the current relay schemas.
Binary frames and invalid frozen frames are refused.

A node is update-only when this server process holds its authenticated update-only
session, or, when the session is elsewhere, its live node row carries the durable
update-only marker: `rejectedProtocolVersion` equals that node's protocol and
`rejectedAt` is null. Only an authenticated update-only registration writes this
marker. Refused hellos never make a node update-only. A stale refusal or a marker
on an offline row does not establish update-only access.

An update-only node is excluded from model placement and requests, terminals,
files, commands, runtime work, metrics, transcription and secrets. Direct requests
to it are refused with a needs-update explanation. The Nodes page and MCP
`nodes_get` show the state and next step. The Update action remains available
subject to the existing owner session, local Full control, remote-update policy,
install-method, service and idle checks. Update-only access bypasses none of them.

On macOS, a forced update of an update-only node is refused when its instances do
not survive a restart. Stop its instances on the machine, then retry **Nodes → Update**,
or run `wsmp update` there. The dashboard cannot stop instances over update-only access.

New CLIs keep heartbeats, update handling and confirmations alive, and skip other
work in update-only mode. `wsmp status` says:

```text
update only: the server speaks relay X; update this node (dashboard Nodes → Update, or `wsmp update`)
```

The real updater downloads and verifies the artifact, arms an independent dead-man,
swaps the executable and restarts the service. A healthy new build connects with full
access and confirms after definition sync and its health window. A build that never
confirms is rolled back by the previous executable. `agent.update.ack` acknowledges
the persisted terminal report, so the node can stop repeating it after reconnects.

## Never change

- Never remove, rename or retype a frozen field, narrow an enum/bound, or add a
  required field in either direction. Only optional server fields may be added.
- Never change the credential, subprotocol echo, challenge statement, signature or
  node-binding handshake for the update channel. Never send a new frame type to
  an older node: released CLIs reject unknown types, even though they ignore new fields.
- Never use update-only sessions for non-update work, or loosen owner/local-trust
  checks to make an update succeed.
- Keep all five discovery fields and their types: `serverVersion`, `protocolVersion`,
  `origin`, `installScript` (`/install.sh`), `enrollPath` (`/api/node/enroll`).
- Keep the HTTP 426 refusal keys and types: `type`, `failure`, `code`, `message`,
  `supportedVersions`, `supportedSubprotocol`.
- Every relay protocol change must retain update channel v1 and pass
  `pnpm test:e2e:update-channel` against every pinned released CLI. Newer nodes stay
  refused until the server is upgraded. Version changes remain owner-only.

## Compatibility matrix

Run on Linux x86_64 with Node/pnpm at the repo's pinned versions, a Rust toolchain
with `x86_64-unknown-linux-musl`, `musl-gcc`, `tar`/xz, installed JS dependencies,
and an isolated Postgres database with this tree's migrations already applied.
No systemd, login session, Docker daemon or root account is needed for the harness.

```sh
WSMP_E2E_DATABASE_URL='<isolated schema-ready database URL>' pnpm test:e2e:update-channel
# One released CLI and server mode:
WSMP_E2E_DATABASE_URL='<isolated schema-ready database URL>' pnpm test:e2e:update-channel --version 1.0.1 --mode bump
```

The default matrix checks 1.0.0, 1.0.1, 1.1.0, 1.1.1, and 1.1.2 musl binaries against the current relay
and a server with a simulated next major relay protocol. Each pair checks successful
update/confirmation,
a correctly checksummed build that never confirms and must roll back, and a
checksum mismatch that must leave the old relay running. Enrollment, owner signup
and update confirmation all use production HTTP/oRPC paths; no SQL seeds are used.
Each release entry pins its `relayProtocol`. Released `wsmp login` requires discovery
`protocolVersion` to equal its own. The harness first enrolls against a bootstrap
server patched to that release's protocol, then stops it and starts the server
under test on the same database and public origin. `wsmp run` can then negotiate
update-only access. There is one bootstrap build per distinct released protocol;
a protocol matching the current server reuses its build. Case labels include
`bootstrap-<relayProtocol>`.

Every server start in the run shares one throwaway `BETTER_AUTH_SECRET` and provider
credential encryption keyring. Each case signs up with a unique email. Retained
users from fenced cleanup therefore still have the correct password pepper during
later cases. Use a fresh isolated database for each run.

In bump mode, the harness requires exactly `relayAccess: "update_only"`. Current
mode requires `"full"` (or an omitted marker) for equal protocols; after a real
protocol bump, older released protocols require exactly `"update_only"` there too.
For each update-only connection it attempts a command run, terminal ticket and secret
set through the owner's authenticated oRPC API (node file tools are agent-only, so the
file probe uses the agent token below). It also creates
a startable runtime through that API, previews a start pinned to the update-only
node, and confirms the preview. The preview must contain no placements or stops
and must explain `upgrade_wsmp`; confirmation must refuse. The probe deletes its
runtime afterward. It creates a ten-minute, node-scoped agent token through
`access.agentTokens.create`, calls `node_file_read` at `/mcp`, and revokes the token
afterward, including on failure. No MCP probe is skipped.
Each work request must return `CONFLICT` with reason `upgrade_wsmp`, the node ID
and the needs-update message (MCP carries these in its error tool result).
The observer checks that these attempts keep the same relay connection
open and introduce no new server-to-node frame types.
Released 1.0.x reports checksum rejection as `refused`/`checksum_mismatch`; the test
pins that behavior and checks that installation never starts.

Sources (including uncommitted changes) are copied under the run's ignored `.cache`
directory with their own dependencies and build output. Only this copy gets
a release version strictly above both the Cargo version and every pinned release,
and the next major relay version/subprotocol. Exact-match patches fail on source drift.
The scratch
server alone permits a loopback HTTP release base and a 30-second rollback window
for the bad-build case; successful trials retain the 180-second default. Production
security settings, release switches, versions, fixtures and protocol constants are
untouched. The real checkout's `git status --porcelain` must remain unchanged.

Each throwaway node gets a short `wuc-` directory under the OS temporary directory
for its home, state and `XDG_RUNTIME_DIR`. Only small files go there; live binaries,
updater staging, archives and scratch builds stay under `.cache`. Before each relay
start, including restarts, the harness requires the control socket path to be under
100 UTF-8 bytes. Released v1.0.1 binds only `state/relay-control.sock`. If the check
fails, set `TMPDIR=/tmp` and retry. Long checkout paths do not affect node sockets.

The fake `systemctl` is first on the throwaway node's PATH. It exchanges request and
response files with the supervisor, logs every call, and implements only the user
manager operations wsmp needs. The relay has the real unit's service flags and
restart policy (exit 75 restarts; 4/5 stop). The supervisor parses the actual
dead-man units written by the released CLI and runs their ExecStart at OnCalendar
time, without a shell. A loopback forwarding proxy records update phases and checks
that update-only outbound frames stay within v1. Its hand-written checks validate
value types, bounds, enums and paired fields independently of server schemas, using
this document as the source. It records each connection separately and requires an
`agent.update.ack` matching the update ID under test. It preserves authentication.
Non-101 upgrade responses, including 426, 401 and 429, retain their status, headers
and body through the proxy, so released CLIs can parse the frozen 426 refusal.

The overall timeout defaults to one hour (`--timeout-secs`, maximum two hours).
The harness records child PIDs, stops its processes and removes temporary files on
success, failure or SIGINT/SIGTERM. Failure output includes server, relay and fake
systemctl logs. It prints the original failure before cleanup. Cleanup attempts every
step, removes the short node directories too, and keeps a failure exit code even if
another cleanup step fails. Test-user deletion is best effort, matching the other
e2e suites: a database fence rejection cannot mask the run's failure. A supplied
download cache is retained:

```text
WSMP_COMPAT_CACHE/<version>/wsmp-x86_64-unknown-linux-musl.tar.xz
```

Set `WSMP_COMPAT_CACHE` to that cache root. Every cached or downloaded archive is
verified before unpacking. A wrong checksum fails loudly; it is never skipped or
silently re-downloaded. No end-to-end builds are needed for the helper checks:

```sh
nice -n 10 node --test scripts/e2e/update-channel/env.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/build.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/probes.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/releases.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/patch.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/check-releases.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/systemd.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/observer.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/paths.test.mjs
nice -n 10 node --test scripts/e2e/update-channel/cleanup.test.mjs
```

After publishing each release, add its version to
[`released-cli.json`](../apps/cli/tests/compat/released-cli.json). Copy the SHA-256
values from the GitHub release's `.sha256` files, including at least Linux x86_64
musl and Apple aarch64 Darwin (also GNU when published). Set `relayProtocol` to the
released binary's relay version (`"4.0"` for 1.0.0, 1.0.1, 1.1.0, 1.1.1, and 1.1.2). Keep all previous releases.
Use `wsmp-<target>.tar.xz` as the file name, run the list helper test, then run the
full matrix. Both release preflight and the CI job `update-channel-compat` run
`node scripts/e2e/update-channel/check-releases.mjs` from the repository root. It
queries tags directly from the canonical repository,
`https://github.com/FlyCockpit/ws-model-proxy.git`, and requires every published
stable `vX.Y.Z` at or above `v1.0.0` in the list, including intermediate releases.
Prereleases and older tags
are excluded. A tag-query failure fails the check. `git ls-remote` works with a
shallow checkout and does not rely on a fork's `origin` or local tags.

For forks or offline work only, `WSMP_COMPAT_SKIP_RELEASE_CHECK=1` is an escape
hatch that skips this completeness check with a loud warning. Use it only when
the canonical tag query cannot run. A skipped check does not prove release
coverage; it does not skip archive verification or the compatibility matrix.
