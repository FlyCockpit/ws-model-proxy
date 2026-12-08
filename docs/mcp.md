# MCP server

WS Model Proxy exposes its operations to MCP (Model Context Protocol) clients as
an OAuth-protected resource at `/mcp`. The surface is on by default.
`WMP_MCP_ENABLED` is the kill switch (`false` closes it). The canonical URL,
protocol profile, OAuth token lifetimes and registration policy are defined in
code. Agent token expiry has a configurable maximum (see
[Agent tokens and connections](#agent-tokens-and-connections)).

The tool catalog (all 28 tools, their procedures, confirmation literals and rate
limits, and every procedure kept off MCP with its reason) is the generated,
test-enforced [docs/mcp-tool-coverage.md](./mcp-tool-coverage.md). The tool
definitions themselves are `MCP_TOOLS` in
`packages/api/src/contracts/mcp-tools.ts`; `apps/server/src/mcp/tools.ts`
registers them. This document holds the longer guidance the tool descriptions
point to, and the server behavior around the tools.

## Tools

Agents work with the user's nouns: nodes, runtimes, pools, profiles, providers,
requests and metrics.

- **Scopes.** Every credential includes `read`, which exposes 7 read tools.
  Six optional scopes add the other tools; all seven together expose all 28. A tool
  outside the credential's scopes is absent from `tools/list` and answers
  exactly like an unknown tool when called. Even with every scope, agents
  cannot change sharing, API keys, agent tokens, provider accounts, enrollment,
  hold lines or node trust; those stay with people. A person chooses scopes
  and allowed nodes at creation or consent and can edit both in Access → Agents
  (see [Scopes](#scopes)).
- **Owned nodes only.** Agents act only on their own user's nodes, within the
  credential's node allowlist. A shared pool or runtime definition never grants
  access to another user's nodes. This also applies to runtime placement,
  profiles and model tests.
- **Node trust.** Commands, files, secrets, metric commands and definition
  changes need a node at Full control. A Relay-only node relays inference for
  the definitions it held when it entered Relay only; agents cannot start,
  stop or change anything there. Trust and credential scopes are independent.
  Lowering trust or narrowing credential access does not remove software an
  agent already left on the node at Full control (a systemd user service, say).
  Host access has the daemon account's permissions, including access to its
  credentials and settings. If you distrust what an agent did, reinstall the node.
- **Execution through other scopes.** On Full control nodes, `runtimes` can
  execute arbitrary shell commands and bind node-local `WSMP_SECRET_*` secrets
  to those commands; `nodes:manage` can configure metric commands that execute
  arbitrary shell commands. Neither requires the `commands` scope. Runtime and
  metric commands run with the daemon account's host permissions, including
  file access, independently of the `files` scope and its allowed file roots.
- **Notes.** Most writes take an optional `note` (1–500 characters);
  `node_command_queue_for_user` requires one, and the deletes,
  `runtime_start`, `runtime_stop` (except with `markStopped`), `profile_apply` and
  `model_test` take none.
  Say what you are trying; people see it beside the change (runtime version
  history, node activity, command log, queued commands).
- **Deleting nodes.** `node_delete` removes a node that is not live: offline, or
  still marked online after its heartbeat went stale (refused with `node_online`
  while it is connected and heartbeating, with no override); its always-on
  runtimes go and instances with a part there stop. It is audited with the
  node's slug and id. People delete any node in the browser.
- **Confirmation.** Deletes take `confirm: "DELETE"`, `node_command_run`
  takes `confirm: "RUN"` and `runtime_stop` with `markStopped` takes
  `confirm: "MARK_STOPPED"`. The literal only proves intent; it never replaces a
  person's confirmation where one is required.
- **Previews.** `runtime_start` and `profile_apply` accept a preview first: it
  shows placements, what stops and hold changes. Preview when unsure.
- **Portable input schemas.** MCP clients send every tool's `inputSchema` to
  their model with each turn, so `tools/list` advertises only shapes OpenAI,
  Anthropic and Gemini all accept (`portableSchema` in
  `packages/api/src/contracts/portable-schema.ts`): nullable fields are `anyOf`
  with `{"type": "null"}` (never a `type` array), literals are one-value string
  enums (`markStopped` and `cancel` are booleans that take only `true`;
  omit them otherwise), `portRange` is a list of two ports, records are plain objects,
  and a tool without arguments has no `properties`. No `const`, tuples,
  `oneOf`/`allOf`, `$ref` or `propertyNames`. The tool's full contract still
  validates every call; `contracts.test.ts` lints the advertised list.

### Commands versus runtimes

`node_command_run` is for one-off work: downloads while experimenting, builds,
diagnostics, benchmarks. It answers within about 15 seconds with the command's
state; poll `node_command_get` (`waitMs` waits up to 30 s, `cancel` requests
command cleanup). A command lives at most its timeout
(default 1 hour) and never longer than the node's command lifetime (1 minute to
24 hours). Each poll returns at most a 64 KiB output tail.

`command` is text (at most 4096 bytes) or an argv, as in a runtime's commands:

- **Text** runs in `shell`, one of the shells the node reports
  (`features.launch.shells` in `nodes_get`: `sh` on Linux and macOS; `pwsh`,
  `powershell` and `cmd` on Windows, when installed). Without `shell` it runs in
  `sh` on Linux and macOS, and in PowerShell on Windows: `pwsh` (PowerShell 7)
  when installed, else `powershell` (Windows PowerShell 5.1, on every Windows
  11). The default is the first of `features.launch.shells`: write for
  PowerShell 5.1 (no `&&`, `||` or `?:`) unless that is `pwsh`. A Microsoft
  Store `pwsh` is never used (it would run outside the job that ends the
  command). It never runs in Git Bash's `sh`, even when that is on `PATH`.
  PowerShell's output is UTF-8. Name
  `shell: "cmd"` for Command Prompt syntax (`dir /s`, `set X=1 && …`); `cmd` gets
  the text exactly as you sent it, but it expands `%VAR%` when it reads the
  whole line (a variable set earlier on the same line stays literal) and treats
  `|`, `&` and `>` as operators unless you escape them with `^`.
- **An argv** (`["curl", "-d", "{\"a\": 1}", "http://…"]`) passes each argument
  to the program without a shell reading quotes, variables or pipes. On Windows
  an `.exe` on `PATH` gets each argument exactly. A `.bat` or `.cmd` (the `npm`,
  `npx` and `pnpm` shims) runs in cmd with each argument escaped for it, so `%`,
  `^`, `&` and `"` reach the batch file as written; an argument cmd cannot be
  given safely (one with a line break, say) fails the command at start
  (`spawn_failed`) rather than run differently. Anything else (a PowerShell
  command) runs in `shell` (default as for text; never `cmd`), which reads it
  as PowerShell does. To reach WSL, use an argv:
  `["wsl.exe", "-e", "bash", "-c", "…"]`. A Microsoft Store app (Store Python,
  `winget`) runs outside the command's job: `cancel` and the timeout do not end
  it or what it started.

A shell the node does not report is refused with `shell_unavailable`. A command
the node could not start (its program missing, an argument cmd cannot be given)
is refused as a bad request saying so. An unusable working directory is refused
with `bad_cwd` (`BAD_REQUEST`), not `node_offline`: use an absolute path or a
path beginning with `~` that resolves to an existing directory whose metadata
the node can access. The daemon account's home directory must also be available,
even with an explicit `cwd`. A later failure to start the process is
`spawn_failed`. A node whose wsmp predates argv commands and `shell` refuses
them (`upgrade_wsmp`);
plain text without `shell` still works there.

Agent host access (commands and files) lets the agent do whatever the wsmp
daemon's OS user can do, including reading that account's node credential and
identity key, editing wsmp's settings, and starting processes that survive
cancellation. It is off until a person enables Full control at the node. Full
control can only be raised locally; a person can lower it from the dashboard
at any time. File tools' forbidden paths and output masking are guard rails,
not a sandbox. No isolation mode exists.

On Unix, cleanup kills the command's process group. Detached processes and user
services can survive cancellation, timeout, trust lowering or credential
narrowing. Browser terminals and queued commands run by a person have that
account's host access too.

Anything that should keep running or serve traffic must be a runtime. A server
started with a command is invisible to the proxy and is subject to command
cleanup. When a step needs a person (for example a `sudo` password), queue it with
`node_command_queue_for_user`; it runs only when they press Run and Enter in
Terminals. Poll its `id` with `node_command_get` as well: the answer has
`queuedForUser: true` and the queued state (`QUEUED`, `RUN`, `DISMISSED`,
`EXPIRED`, `REFUSED` or `WITHDRAWN`) and never output, since the person runs it
in their terminal.

Run opens a terminal; it never sends Enter. On a node with browser terminals off
(`wsmp config set-human-terminal`) Run is refused (`browser_terminals_off`) and the command
keeps waiting. A single printable ASCII line is
pre-typed after the shell's output settles. Commands with tabs or inner line
breaks wait for that tab's shell to enable bracketed paste and for all output
handed to xterm to finish parsing, then go as one bracketed paste in one encrypted
input frame (LF becomes CR inside the markers). The mode is checked again after
sealing and whenever held input resumes. A command is typed at most once per tab,
and never after the person typed or pasted there first. Select text and follower
takeover rules still apply. Live output on the current attach is also required
for tabs and multi-line commands, on both a fresh open and a reattach: replayed
safe-paste settings cannot establish readiness, even after a quiet gap. Without
certain live output the tab keeps the Copy command fallback. Single lines keep
their quiet-period behavior after replay.

Empty commands, trailing line breaks, CR, escape/control characters and non-ASCII
text are never pre-typed. No line may exceed 2048 bytes, and text plus the 12 paste
marker bytes must fit the CLI's 256 KiB input queue and the sealed-frame limit.
The terminal tab explains refusals and offers Copy command; a shell without safe
paste gets that note about two seconds after its first output. A command shows one
note: once dismissed it does not come back, whatever the person types next. It is never typed
after that note, even if the shell enables safe paste later. Waiting and Recently closed items
also offer Copy command, with a bounded, keyboard-scrollable review and line count.
A failed clipboard write asks the person to select and copy manually.

- **Expiry.** A queued command expires `expiresInHours` after it was queued
  (default 24, at most 168). Past that it reads as `EXPIRED` at once, and the
  hourly retention sweep stores `EXPIRED`. Revoking the credential that queued
  it expires it too. Narrowing expires it when the credential loses `commands`
  or access to that node (`credential_lowered`). Decided commands (run, dismissed,
  expired, refused or withdrawn) are deleted 7 days later; the node audit keeps
  the command's digest for 90 days.
- **Withdraw.** `node_command_get` with `cancel: true` withdraws a command that
  is still `QUEUED` (`WITHDRAWN`, audited). Only the agent credential that
  queued it (the same agent token, or the same OAuth client grant) can withdraw
  it; another credential gets `not_your_command`. A command the person already
  ran, dismissed or that expired cannot be withdrawn (`command_not_running`).
- **Run and dismiss are human-only.** Only the person runs or dismisses a
  queued command, on the Terminals page; there is no MCP tool for either.

### Stops that cannot be proven

A stopping instance keeps its resources and ports until its node proves the
stop. Every command the node runs for a rank (prepare, start, after-join,
stop, status, health) runs in that rank's systemd user slice, so whatever a
command leaves behind (a fork, a `setsid` daemon) stays where the node looks.
A stop runs the stop command, stops the rank's units, then ends everything
left in the slice (SIGTERM, then SIGKILL after 10 seconds); status and health
checks never kill anything. On Linux these commands need the systemd user
manager (lingering, or wsmp running as the installed `wsmp.service`).
The node proves the stop from what it observes itself: no process is left in
the rank's units or its slice, and every port reserved for the rank (`port`
and the distributed port) is free. For a `process` runtime the `status`
command is not needed for that proof and cannot block it (a stub `status:
"true"` would say "alive" forever). A run whose processes may live outside
the slice also needs its `status` command to say stopped (exit 3): a
`service` runtime (a start that hands off to docker or a service manager
escapes the slice on purpose), any step a person ran in a terminal (a
prepare too), and any run on a node without systemd units. A `status`
command that can never say stopped (`true`, `:`, `exit 0`; new definitions
refuse it) counts as none on a node with systemd units, so a version saved
earlier with one is proven by its empty units and free ports; on a node
without units such a run stays unproven. The same proof is
required again before a repeated stop answers stopped and before the node's
inventory reports a rank stopped. A stop step completes as soon as this proof holds. When the stop
steps fail, the server asks the node for a status probe that checks the same
proof; the stop then completes with no person involved. Only when the node
cannot prove it (still alive, or offline for 10 minutes) does the instance
show `needsOperator: "MARK_STOPPED"`; the probe is repeated every 5 minutes, so
a later proof still completes it. Each rank's `lastStopCheck.errorCode` says
why the last probe failed: `process_alive`, `process_unknown` (the node could
not read its units), `port_in_use`, `port_held_outside_runtime` (nothing is
left in the rank's units, yet a reserved port is still held: usually
something the run started escaped them, such as containers from `docker
compose up -d` or a server that daemonizes; any other process on that port
reads the same), `status_running`, `status_unknown`,
`unowned_service` (runs outside the node's units with no `status` command), or
`not_stopped` from a node too old to say.

To mark such an instance stopped, call `runtime_stop {instanceId,
markStopped: true, confirm: "MARK_STOPPED"}` (optionally `nodeNumber` for one
node of a multi-node instance, and a `note`). It touches nothing on the node.
Agents may do this only on Full-control nodes (`trust_relay` otherwise). The
claim stays counted until a status probe proves the stop, but the instance
settles STOPPED. A start queued behind it (`waits_for_stop`) keeps waiting
until the claim is released (a proof or a person's release), like placement,
which never counts a claim marked stopped as free. The
probes go on after that, also on a STOPPED instance, and the first one that
proves the stop releases the claim; `lastStopCheck` keeps showing why.
`runtimes_get` keeps listing a STOPPED or FAILED instance while any of its
ranks is still reserved, with that `reserved` state and `lastStopCheck`
(instance rows leave out null fields and empty lists: an absent field is
null, e.g. no `nodeSlug` means the node was removed). Marking such a rank
stopped again answers CONFLICT with the last automatic check's result. Each
node marked stopped writes a `marked_stopped` row in the node's activity.

An instance that crashed (any runtime, with or without reservations) restarts
automatically after its backoff. Its claims were released meanwhile, so the
restart first checks for room like a start does: its own nodes and ports, and
its reservations again by labels. When that check refuses (not enough memory,
a port in use, a node offline or on hold, no node with the labels), the
instance stays `STOPPED` with `phaseReason` `waiting_<reason>` (for example
`waiting_not_enough_memory`), retries every 30 seconds, and does not use its
restart budget (`restartsInWindow`) while it waits. The runtime page shows the
reason. A restart keeps its ports only while they are free and inside the
node's port range now; otherwise it takes other ports from the range (a port
the launch fixes never moves). An instance an agent started restarts
automatically only while every node it holds, reservations included (a replaced
run's too), is at Full control; otherwise it waits with `waiting_trust_relay`
until a person restarts it or the node is at Full control again.

A restart of an instance that may still be running (`runtime_start` with its
`instanceId`, or an automatic restart of a rank marked stopped) keeps what the
old run holds counted until the new run's leading stop proves it stopped: its
memory, GPUs and ports, beside the new claims. On one node the old and new
claims of the instance overlap instead of adding (memory is the larger of the
two, GPUs and ports the union), so restarting one of two models that share a
node costs only that model's growth. A restart that would fit only once the
old run's claims are released is refused `restart_overlap_no_room` (stop the
instance first and start it once the stop is confirmed); an automatic restart
waits with `waiting_restart_overlap_no_room`.

Placement work is bounded: one start (or profile apply, or automatic restart)
plans with at most a fixed amount of work (fits tried, nodes checked, stops
considered). A plan that needs more, on a very large fleet with many stops to
try, is refused `placement_too_complex`: pin the nodes (`nodeIds` or a
profile), or start fewer at once.

Every restart (automatic, `runtime_start` on an instance, a profile apply, or
`runtime_update` with `restartRunning`) begins a new run of the instance in
the same change that records it. From then on nothing of the earlier run is
sent to the node, and its late answers change nothing: a stop or status
probe answer, a readiness or start result, an operator screen, or a node
inventory record about the earlier run releases nothing, does not make the
new run READY and does not stop it. Inside a run, an inventory record proves a
stop only when it was taken after the run's last launch. So the new run's
port, memory, GPUs and reservations stay held until that run's own stop is
proven (or a person releases them). `runtimes_get` lists what still holds for
it: each rank's `previousClaim` (port, dist port, memory, GPUs) and the
instance's `supersededReservations`, beside the current claims (each rank's
port, dist port and GPUs) and `reservations` (memory and GPUs).

The new run first stops what the earlier one left running: its leading stop
names the process that actually runs (its launch version, port and unit, even
when the restart changed the definition). Once a node proved a rank's stop,
no later stop names what was launched before it (nor a port another instance
took since), and its definition is no longer kept on the node. A release
without proof keeps the launch: the next restart's leading stop still names it,
and its definition stays. The leading stop waits until every launch of the
earlier run that was sent has answered (bounded by that step's timeout).
An earlier run's confirm screen nobody accepted is closed; a person's run that
was already accepted keeps running, and the new run's stops wait for it. Once
that accepted run is past its timeout, its person is asked to look at it
(`needsOperator` `STEP`, listed in Needs you with that step, so its terminal
can be opened again), as for a run of the current run. The step is never cut
off, and its answer still changes nothing about the new run. If the server
could not record that the person pressed Enter (a failed database write), the
relay delivers it again (after 1, 2, 4 ... 32 seconds), and whenever the server
next asks about the step and the node says the command runs, it records the
acceptance then (its timeout counted from when the screen came up), so the
run is never lost from Needs you.

A node inventory that cannot be dated against the run's launch (a missing
record) no longer
counts as a crash by itself: it makes a health probe due now, and the health
thresholds decide (`failureThreshold` failed probes make it UNHEALTHY, and
`unhealthyRestartMs` later it is stopped and restarted). A probe nobody answers
fails only when its 60-second timeout passes, so with no answers this takes up
to about `failureThreshold` × 60 s + (`failureThreshold` − 1) × `intervalMs` +
`unhealthyRestartMs`, plus scheduling. A record that names the current run's
step and says stopped is still a crash at once. An inventory the server could
not classify (a database error) is refused as a whole (`runtime.inventory.error`):
the relay keeps serving what it served, and the node's next inventory is read
again. Of two inventories of one node, an older one that finishes later never
replaces what the newer one published.

When the node can never prove the stop (a run launched with a status command
that always says running, a node that is gone), only a person can free that
capacity: **Release resources** on the runtime or node page ("I've checked,
release it"). It frees the reserved port, memory and GPUs at once, through the
same release a proven stop uses; the old process may still be running, so the
dialog asks the person to check the node first and shows why the stop is not
proven (`status_running`, `port_in_use`, node offline, ...). The rank records
who released it, when and that reason (`releasedUnproven` in `runtimes_get`),
the node's activity gets a `claim_released` row, and the rank leaves the
5-minute stop checks. A proof that arrives later changes nothing; if the old
process still holds the port, the next start there fails with the usual
reasons. Agents, API keys and the CLI relay can never release.

An agent may ask instead: `runtime_stop {instanceId, nodeNumber?,
requestRelease: {findings, evidence?}}` on a part marked stopped on a
Full-control node (`trust_relay` otherwise), with what it checked (`findings`
up to 4,000 characters; `evidence` up to 8 `{command, output}` pairs). The text is cleaned like node command output (control
characters removed, wsmp credentials redacted, clipped to those lengths) and
shown to the person as the agent's unverified words; a command that is empty
once cleaned is refused. One request may wait per part
(`release_request_pending`); it shows on the runtime page, in Needs you and as
the rank's `releaseRequestId`. The person approves (the same release) or
declines. `requestRelease: "withdraw"` takes back the calling agent's own
request. A request expires after 24 hours and is cleared when the hold ends by
itself (a proof, a restart, the node deleted) or the agent's credential is
revoked.

### Runtime definitions

`runtime_create` and `runtime_update` take the definition as `spec`
(advertised as a plain object to keep `tools/list` small; the server validates
it in full and refusals name the failing path). Start from
`runtimes_get {presets: true}`, or copy a definition shared with you with
`forkFrom`. The schema is `runtimeSpecSchema` in
`packages/api/src/lib/runtime-spec.ts`, and the node validates the same rules.

`nodeId` is only for always-on runtimes (which require it). To pin a startable
runtime, use `spec.launch.labels`, `runtime_start` `nodeIds`, or a profile.

A spec has exactly one of:

- `address` (an **always-on** runtime: a server that is already running):
  `{ baseUrl, auth?, headers? }`. `baseUrl` is `http(s)://host[:port][/prefix]`
  with `localhost` or an IP literal as host, written in normalized form.
  `auth` is `{ mode: "bearer" }` or `{ mode: "header", header }` plus
  `env: "WSMP_SECRET_…"`; `headers` are `{ name, env }` pairs. Secrets are
  referenced by name only. The proxy never starts or stops it:
  `runtime_start` (with or without `instanceId` or `preview`) refuses with
  `always_on_runtime`. Its health is probed automatically; `model_test`
  checks it now.
- `launch` (a **startable** runtime: commands that start one):
  - `management`: `process` (the node owns the process: every process stays in
    the unit the node starts; a start that hands off to docker or a service
    manager must be `service`) or `service` (stop and a `status` command prove
    it; exit 0 alive, exit 3 stopped). A `status` command must be able to say
    stopped: `true`, `:`, `exit 0` and the like are refused (`systemctl
    is-active --quiet <unit>` exits 3 for a stopped unit). <a id="process-detached"></a>A
    `process` start that hands off anyway (`docker compose up -d`, a server
    that daemonizes) is caught once its port answers while nothing is left in
    its unit: the start fails with `phaseReason: "process_detached"` and is not
    restarted. Whatever it started runs outside the node's control, so the
    stop cannot be proven while it holds the port; stop it by hand and redefine
    the runtime as `service` with real `stop` and `status` commands.
  - <a id="docker-compose"></a>A Docker Compose stack is a `service` with
    detached commands:

    ```json
    {
      "management": "service",
      "commands": [{
        "start": "docker compose up -d",
        "stop": "docker compose down",
        "status": "out=$(docker compose ps --status running -q) || exit 1; [ -n \"$out\" ] || exit 3"
      }]
    }
    ```

    The status command exits 0 while a container of the project runs and 3
    once none does; when `docker compose ps` itself fails (the daemon is down,
    no compose file in the working directory) it exits 1, which the node reads
    as "cannot tell" rather than stopped. A plain `... | grep -q . || exit 3`
    would answer stopped on such a failure. Run the commands from the
    project's directory (e.g. `cd /srv/llm && docker compose up -d`) or pass
    `-f <file>` to each. Avoid a foreground `docker compose up` as a `process`
    start: the containers run under dockerd, outside the rank's slice, so the
    node cannot see or stop them itself; compose's own 10 s stop timeout races
    wsmp's 10 s grace before it kills the slice, which can leave containers
    running; and a container with no published port (a GPU-only worker) can be
    reported stopped while it still runs and holds the GPU.
  - `groupSize` (1–64 nodes), `resources` (one entry, or one per rank:
    `{kind: "none"}`, `{kind: "unified", memoryGb}`, `{kind: "cpu", ramGb}` or
    `{kind: "discrete", gpuCount, vramGb, ramGb?, vendor?}`), `labels` the node
    must carry, optional `port: {fixed}` (≥ 1024, single node only), and
    `fabric` (multi-node only).
  - `reservations` (single node only, at most 8): memory the runtime holds on
    other nodes while it runs, for a launcher that starts work there itself
    (for example over SSH). Each is `{labels, resources}`: `labels` (at least
    one) pick the node, `resources` is a `resources` entry. Every reservation
    lands on its own node with all of its labels, never the runtime's node;
    `runtime_start` `nodeIds` and profile pins move only the runtime's node.
    Placement counts a reservation like a rank's claim, so nothing else is
    placed into that memory. The reservations are placed together, so the
    order of the entries never decides whether they fit. A start that cannot
    place one is refused with the reservation's labels and, for each node with
    the labels, why not (offline, on hold, not enough memory, or needed by
    another reservation); the refusal (preview `refusals[]` and the error's
    `data`; for an MCP tool error, `structuredContent.error`) carries
    `reservation: {index, labels, nodeSlug}`, and the message names the reason
    and nodes before the labels. A reservation no node can take at all (no
    node with its labels, or fewer such nodes than reservations need) is
    refused once, before any node is tried for the runtime. Nothing is ever sent to
    a reserved node: health, readiness and stop proofs run on the runtime's own
    node. A reservation holds exactly as long as the runtime's claim (a
    stopping runtime keeps it until the stop is proven; marked stopped, it
    stays counted). A restart that moves, shrinks or removes a reservation of
    a run that may still be running keeps the old reservation counted until
    the new run's leading stop proves the old run stopped (on the same node,
    the old and new reservation overlap: the larger one counts). Deleting the
    runtime's own node does not release the claim while it holds reservations
    on other nodes: nothing can prove the stop then, so a person marks it
    stopped and releases it. An automatic
    restart after a crash (of any runtime) checks for room like a start (the runtime's own
    nodes and ports, reservations again by labels, their previous nodes
    first); when the planner refuses (not enough memory, a port in use, a node
    offline or on hold, no node with the labels, ...) the instance stays
    `STOPPED` with `phaseReason` `waiting_<reason>` (the refusal's reason, for
    example `waiting_not_enough_memory` or `waiting_node_offline`) and tries
    again every 30 seconds, without using its restart budget. A reserved node that goes offline makes the instance
    `UNAVAILABLE`, and it is stopped after `unavailableStopMs` unless the node
    returns first; a deleted one stops it at once. Nodes never see
    `reservations` (it is not part of the launch hash), so changing only the
    reservations of a running instance needs a restart (`needsRestart`,
    `launch_changed`) to place them again, and the version's `launchChanged`
    is true. A definition update with `restartRunning` places them again, as
    `runtime_start` with the instance id would. The instance view lists
    `reservations` (node, labels, `memoryGb`, `reserved`), the start preview
    lists where each goes, and node views count them in `reservedNowMemoryGb`
    and list them with `role: "reservation"`. The runtime's commands are told
    which nodes the run got: `WSMP_RESERVATION_COUNT`, and per reservation
    `WSMP_RESERVATION_<index>_NODE` (the node's slug),
    `WSMP_RESERVATION_<index>_NODE_ID` and, when placement gave it GPUs there,
    `WSMP_RESERVATION_<index>_GPUS` (indices such as `0,3`, the format the
    rank's own `CUDA_VISIBLE_DEVICES` gets); a stop of an earlier run gets the
    nodes (and GPUs) that run got. Every 1.0 node supports reservation reporting. Agents may
    restart, stop, mark stopped or ask to release a runtime only while every
    node it holds, reservations included, is at Full control (`trust_relay`
    otherwise), and an agent's start fails `trust_relay` when a reservation's
    node was lowered after placement. A profile counts an instance as running
    on every node it reserves: an instance whose reservation is on a hold-line
    node, or that reserves a profile node from outside the profile, is stopped
    by the apply.
  - `commands` (one entry, or one per rank): `start` required; `stop`
    required for `service` and for an interactive stop, optional for `process`
    (the node's stop ends everything in the rank's slice and proves it, so a
    process runtime needs no stop command of its own); `prepare`, `afterJoin`,
    `status`, `health`, `interactive` (steps a person completes in a
    terminal; they need `management: "service"` for start or afterJoin, and a
    `status` command) and `timeoutsSec` (prepare ≤ 24 h,
    default 1 h; start and afterJoin ≤ 1 h, default 15 min; stop default 5 min;
    status default 1 min). Commands may use `{{port}}`, `{{node_rank}}`,
    `{{nnodes}}`, `{{dist_port}}`, `{{memory_gb}}`, `{{gpu_ids}}`,
    `{{vram_gb}}`, `{{memory_fraction}}`, `{{head_addr}}`, `{{fabric_ip}}`,
    `{{fabric_iface}}` and `{{fabric_rdma_device}}`.
  - `secrets`: node secret names exported to every command.
  - `readiness: {path, expectedStatus, timeoutMs}` (required when the runtime
    serves models) and the required `health: {intervalMs, failureThreshold,
    successThreshold}`. An UNHEALTHY instance (`phaseReason:
    "health_failed"`) shows why its last probe failed in `healthDetail`:
    `serving_unconfirmed` (the serving process is gone from its unit),
    `http_<code>`, `connect_refused`, `timeout`, `unreachable`,
    `command_failed` (the `health` command) or `status_not_running`.

A runtime that serves models also declares `api` (`openai` or `anthropic`),
`engine` (`vllm`, `sglang`, `llama_cpp`, `ollama`, `lm_studio`, `other`),
`modelType` (`llm`, `embeddings`, `transcription`) and `models` (`{id,
capabilities?, embeddingContract?, transcription?}`; without `capabilities`,
or with an empty list, a model has its type's: `text_generation`, `embedding`
or `audio_input`), and may set a
`metricsReader` (`builtin`, a `route`, or a `command`) and `expandMedia`
(inline remote media for servers that cannot fetch URLs). A startable runtime
without models is a **service**: it claims its resources but is never a pool
member.

Whether a served model takes tool calls and reasoning (thinking) controls is
not detected: declare it with `runtime_update`'s `modelCapabilities`
(`{runtimeModelId, capabilities?, tools?, reasoning?, reasoningConfig?}`, where
`tools` and `reasoning` are each `true`, `false`, or `null` for unknown) once
you know it, for example from the engine's tool-call parser flags. You can also
override a served model's reasoning levels and default with `reasoningConfig`
either for all surfaces (`{supportedLevels?, defaultLevel?}`) or per protocol
surface (`{openaiChatCompletions?, openaiResponses?, anthropicMessages?}`, each
taking `{supportedLevels?, defaultLevel?, encoding?}`, or `null` to clear one
surface). Setting a `reasoningConfig` override requires `reasoning: true`;
passing `reasoningConfig: null` clears the override back to what the node
declared. The effective config for a surface is the owner override if set, else
node-declared.

A pool sends tool or reasoning requests to members declared `true` first, then
to unknown members, and never to a member declared `false` (a reasoning effort
of `"none"` still reaches `false`, though it is kept off reasoning members
whose `supportedLevels` exclude `"none"`). When a request asks for a specific
reasoning level (`reasoning_effort`, `reasoning.effort`, `output_config.effort`,
`effort`, or Anthropic `thinking`), pools filter out members that cannot serve
that level before the normal routing order (cache affinity, metrics, and limits
stay unchanged); requests with no level use each member's own default; if no
member can serve the requested level, the proxy returns `400`
(`unsupported_capability`). Directly addressed models are not filtered.
`runtimes_get` shows the declarations and effective `reasoningConfig` on each
served model. `/v1/models` advertises `supports_tools`, `supports_reasoning`,
`reasoning_levels` (in canonical order `none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`) and `default_reasoning_level` (and mirrors them under
`capabilities`) from the effective config for the surface being served, omitted
when reasoning is unsupported or levels are unknown. Pools and aliases
advertise the union of their active local members' `reasoning_levels` and
`default_reasoning_level` only when every active member supports one shared
default (omitted otherwise, and omitted on `:external`).

Put model downloads and other setup in an idempotent `prepare` step, so applying
a profile on a fresh node fetches weights by itself. A spec is at most 48 KiB as
canonical JSON and one command at most 4 KiB. `limits` (null: automatic) and
`advanced` settings are separate inputs; `runtimes_get` shows their keys and
effective values. Limit edits apply live; a changed definition saves a new
version and needs `restartRunning` to reach running instances. That restart
is the restart `runtime_start` with the instance id makes, without stopping
other instances: each instance is placed again on its nodes by the planner
(capacity, labels, ports, definition slots and reservations, with the new
version's claims). An instance the planner refuses is listed in `needsRestart`
with the refusal's reason (for example `not_enough_memory` or
`label_mismatch`); the new version is still saved. Without `restartRunning`,
each instance whose launch changed is listed with `launch_changed`.

A node holds at most 128 server-origin runtime definitions it needs, at any
trust (a Relay-only node raised to Full control is sent all of them): the version of everything that runs or is stopping there (a restart
counts both its old and its new version until the old run's stop is proven),
and the version every unfinished step there names. These are always sent to
the node; only other versions (current versions to start next, profile pins)
are left out when the node is full. A start, restart or profile apply that
would make a node need a 129th definition is refused
`definition_slots_full` (the subject is the node; an unpinned start goes to
another node). `runtime_update` with `restartRunning` lists such an instance
in `needsRestart` with `definition_slots_full` (the new version is still
saved), and an automatic restart waits with `waiting_definition_slots_full`
without using its restart budget. Stop an instance on that node, or wait for
restarts to finish. Relay-only nodes start only versions they hold.

### Request compatibility

Engines differ in what they accept, and harnesses send what they send. Every
runtime version has a `compat` setting (`runtime_create` / `runtime_update`
take it as a plain object that **replaces** the whole setting; `null` returns it
to automatic; schema `requestCompatSchema` in
`packages/api/src/lib/request-compat.ts`). The same policy applies to every
request the runtime receives, forwarded natively or translated between
protocols:

- `unknownFieldPolicy`: `auto` (default) drops unknown **non-semantic** fields
  the engine does not accept; `forward` sends everything as written; `strict`
  refuses unknown fields with a 400 naming the field.
- Semantic fields are never dropped automatically: `model`, `messages`,
  `input`, `instructions`, `system`, `prompt`, `tools`, `tool_choice`,
  `response_format`, `text.format`, `stream`, `max_tokens`,
  `max_output_tokens`, `max_completion_tokens`, `temperature`, `top_p`,
  `top_k`, `min_p`, penalties, `stop`, `n`, `seed`, `logprobs`, `reasoning`,
  `reasoning_effort`, `thinking`, `prediction`, `parallel_tool_calls`,
  output constraints (`guided_*`, `structured_outputs`, `grammar`,
  `json_schema`, `logit_bias`), `chat_template_kwargs`, conversation state
  (`previous_response_id`, `conversation`) and embedding `dimensions` /
  `encoding_format` (the list is `SEMANTIC_FIELDS`). When the engine rejects
  one, the caller gets a clear 400 naming it with the engine's words.
  `allowDropSemanticFields: [path]` accepts losing one.
- `rewriteRules` (at most 32, applied in order, optionally per `endpoint`):
  `{op: "rename", path, to}`, `{op: "drop", path}`, `{op: "default", path,
  value}` (only when the caller did not send it), `{op: "clamp", path, min?,
  max?}` and `{op: "mapRole", from, to}`. Paths are dotted, with `[]` for every
  element of an array: `messages[].cache_control`. Rules cannot touch `model`
  or `stream`, credential- or address-like keys, and defaults cannot add
  content, adapters, files or media.
- `headers`: per client header (`anthropic-beta`, `anthropic-version`,
  `openai-beta`, `openai-version`, `idempotency-key`, `x-request-id`,
  `request-id`) `forward` or `strip`. Auth headers are never forwarded; the
  node adds its own upstream credentials from its secrets.
- `extras`: `streamUsage` and `topK` override whether the proxy adds
  `stream_options.include_usage` or renders `top_k` (automatic: from the
  engine's description, what was learned and the engine kind; unknown engines
  get neither). Missing usage is estimated and marked as estimated.
- `response`: `reasoningField` (`auto`, `reasoning`, `reasoning_content`,
  `strip`) and `stripNonStandard` shape native Chat and Messages answers;
  finish reasons, thinking signatures and missing Anthropic usage are always
  normalized.

What the engine accepts is learned per runtime launch: from its OpenAPI
description (`GET /openapi.json`, read through the node from a loopback engine
when an instance becomes ready) and, without one, from its 400s (the named
field is dropped and the request sent once more, before anything reached the
client). `runtimes_get` shows it as `requestProfile`; `runtime_update
{relearn: true}` forgets it. Requests record what was dropped or rewritten
(names only) in `requests_list` as `compat`.

### Model-name aliases

Harnesses that hard-code a model name (`gpt-4o`, `claude-sonnet-4-5`) can call a
pool through an alias: `pool_update {poolId, aliases: {set: [{name,
apiKeyId?}], remove: [aliasId]}}`; `pools_get {aliases: true}` lists them. An
alias lives in your own namespace (for every key, or one key, which wins), only
resolves to a pool the key in use can call, and is listed by `/v1/models`. A new
alias may not take a pool ID you can call; when a pool shared with you later
gets an ID one of your aliases has, the alias wins for you until you rename or
delete it: that name reaches the alias's pool everywhere (also `model_test`),
and `pools_get` marks the alias `hides` and the share `hiddenByAlias`. Agents may manage aliases; API keys stay
people-only. The model API accepts the key as `Authorization: Bearer`,
`x-api-key` or `api-key`.

### Node memory and placement

Detected `memoryGb` uses the OS physical total (`memoryTotalMiB`), falling back to
`unifiedMemoryMiB` only when no total was sent. `acceleratorMemoryGb` separately reports what
the GPU can address. Browser/agent declarations still override node config, then detection,
for each field. On AMD APUs, physical memory includes the BIOS VRAM carve-out; the GPU pool is
carve-out + GTT (capped by TTM and physical RAM). Defaults often limit that pool to about half
of RAM. Apple uses OS RAM and its separate wired GPU limit; GB10's pool equals OS RAM.

`usableMemoryGb` subtracts reserved RAM, unified GPUs' reserved VRAM, and 2 GiB OS headroom on
unified nodes. GPU-side memory means both VRAM claims on unified GPUs and `unified`-kind model
entries (`memoryGb`). They consume both usable RAM and the node's shared accelerator budget:
effective `acceleratorMemoryGb` minus unified GPUs' reserved VRAM, across all unified GPUs
together. OS headroom is charged only to RAM. Unknown accelerator memory adds no extra cap.
CPU entries (`ramGb`) and a discrete entry's `ramGb` consume RAM only.

On detected AMD APUs, RAM-only claims cannot use the BIOS VRAM carve-out. With physical memory
P, carve-out C, headroom H, GPU-side usage G and RAM-only usage R, placement requires G <= A,
R + G <= P - H, and R <= P - C - H, before the corresponding reservations are deducted.
GPU memory uses the carve-out first, then GTT system RAM. A declared `memoryGb` is an operator
budget, so no carve-out is inferred from detection for that total. Apple's RAM figure shows
physical memory while its wired limit still caps GPU-side memory. On a unified node
GPU-side memory is capped by the effective `acceleratorMemoryGb`, not by a declared `memoryGb`
(declare `acceleratorMemoryGb` to change it); one declared earlier is now a real cap; review
old workarounds. Reservations and restart growth obey every pool, with old/new claims
overlapping independently in each. Previews, runtime starts and profile applies share these
rules. Refusals reuse `not_enough_memory` and name only the additional limits that failed.

Use `wsmp hardware` to inspect the separate totals and detection notes. To increase AMD's
GPU-addressable pool, raise `ttm.pages_limit` / `ttm.page_pool_size` kernel parameters (4 KiB
pages on these machines) and reboot; `amdgpu.gttsize` is deprecated on recent kernels. See the
[CLI hardware guidance](../apps/cli/README.md#run-the-relay) for units, an example and kernel
version caveats. Live `MemAvailable` is a warning signal, not either placement limit.

### Node metric commands

`node_update` takes `metricCommands`: at most 16 entries (32 KiB together) of
`{ name, command, shell?, intervalSecs (5–3600), timeoutSecs (1–60), format, map? }`.
`command` and `shell` work as for `node_command_run`: text runs in `shell`
(default `sh`; on Windows PowerShell, the first of `features.launch.shells`),
or an argv starts its program with no shell. A metric that runs often should be
an argv when it is one program (`["nvidia-smi", "--query-gpu=power.draw",
"--format=csv,noheader,nounits"]`): on Windows every PowerShell run costs a few
hundred milliseconds of CPU, where an `.exe` starts at once. Name
`shell: "cmd"` for Command Prompt text. A shell the node does not report is
refused (`shell_unavailable`).
`format` is `lines` (`<metric> <value>` per line), `json` or `prometheus`.
Without `map`, `json` reads a top-level number and `prometheus` the first sample,
recorded as `name`. `map` names up to 16 metrics, each `{ series, labels?,
aggregate?, scale?, divideBy? }`, where `series` is a Prometheus series name or
a JSON pointer.

### Metrics

`metrics_query` reads the minute and hour rollups, never the request log.
The answer is `{ start, series: [{ group?, at, values }], totals, truncated? }`:
a point's time is `start + at × step`, buckets with no data are left out, and a
metric with no data is left out of `totals`. Values are ms (latency, TTFT,
queue wait), tokens/s, GB, percent (`*_pct`) or fractions 0–1 (KV usage,
`full_ratio`, `cache_hit_rate`, `cloud_share`). At most 720 buckets and 2,880
buckets × metrics per query; a grouped answer keeps the largest groups that fit
(at most 10) and says `truncated`. Group key `""` collects rows without one
(cloud traffic has no node). Engine load and node gauges are kept 8 and 7 days;
`custom:<name>` reads node metric command values (average per bucket). A pool
shared with you answers request metrics of your own requests only, ungrouped or
by `source`.

Tests are not load: `model_test` (source `AGENT_TEST`) and the web Test page
(source `TEST`). Request metrics leave them out, as the Overview does, and
`totals.tests` counts the ones left out (absent when there are none). Pass
`includeTests: true` to count them like any other request, for example to group
a bench by `source`. A test of a runtime
(`runtime:<id>:<model>`) does not go through a pool: it counts in that runtime's
(version, node, instance) metrics, never in a pool the runtime serves. Test the
pool's callable ID to exercise the pool. Rollups are written with each
request's completion, so a finished test shows up at once.

`model_test` needs `models:test`. A pool shared with the user can be tested only
when all candidate node placements belong to that user and are allowed by the
credential. If any candidate uses another user's node or a disallowed node, the
whole target is refused like an unknown target; the agent cannot use a shared
pool to reach someone else's hardware. This includes every distributed rank.
Benches still require an owned pool or runtime; `:external` tests are refused.

### Node files

`node_file_read` reads, stats, lists or searches under the folders the node
allows and returns an `etag`. `node_file_write` (write, mkdir, rename, delete)
and `node_file_edit` (exact-text replacements, at most 20 per call) change
files; pass the etag you read as `ifMatch` so a file that changed since is
refused instead of overwritten. The node enforces its own roots and refuses
secret files.

- **Who.** An agent token or OAuth connection with `files`, on its own user's
  allowed node at Full control. Even file reads require `files`; `read` alone
  does not expose file tools. People signed in to the web app use a browser
  terminal instead.
- **Paths.** Absolute paths under the node's file roots only: `~` and relative
  paths are refused, not expanded. `nodes_get` lists the roots under
  `features.files.roots` and where they come from under `features.files.source`:
  `default` (the user's home directory, used until a person sets roots),
  `configured` (`wsmp config set-file-roots`) or `disabled`
  (`wsmp config set-file-tools off`). A refused path's error lists them too. wsmp's own
  config, credentials, secrets, runtime stores, state directory, service unit
  and binary are off limits (writes) or read-only (config).
- **Roots are node-only.** Only a person at the node sets the roots. No MCP
  tool changes them, and `wsmp config set-…` (like the other commands that
  change wsmp itself: `login`, `trust full`, `secret`, `logout`, `run`,
  `terminal approve`, `recover --apply` and `service
  install|uninstall|env-sync`) refuses to run from a command, job or terminal
  wsmp started. These subcommand guards do not prevent a standard shell command
  from editing files as the daemon account. Ask the person to change roots.
- **Reads paginate.** A read returns at most 400 lines and 32 KiB at a time
  (`limit` up to 2,000 lines), never `too_large` for files up to 64 MiB. When the file goes on, the
  result has `more: {startLine, byteOffset?}`: call again with
  `offset: more.startLine` (and `byteOffset: more.byteOffset` when a single long
  line was cut). A 2 MiB text file is read in pages this way.
- **Writes.** `node_file_write` without `ifMatch` only creates a new file; with
  `ifMatch` it replaces exactly the version you read. `node_file_edit`
  requires `ifMatch`. Content is at most 1 MiB (UTF-8 text or base64, measured
  decoded); a larger write is refused as invalid input (`content`). The MCP
  request body is capped at 1 MiB as well, so the largest write that fits is a
  little under 1 MiB of plain text, or about 750 KiB (decoded) as base64.
- **Errors.** `data.reason` carries the file error code (`path_denied`,
  `conflict` with the current etag, `exists`, `not_found`, `too_large`, ...).
  An `outcome: "unknown"` means the change may or may not have happened: stat
  the path before retrying.
- **Audit.** Every operation writes a node activity row with the path, size,
  outcome and credential, never the content. Revoking the credential or banning
  the owner cancels operations in flight. Removing `files` or access to the
  operation's node cancels it too.

### Results and errors

A result is JSON in the text content and in `structuredContent.result`. Output
is redacted (no secret WMP holds ever appears), made JSON-safe, and capped at
256 KiB; a larger result fails with `OUTPUT_TOO_LARGE`. The `nodes_get` list
rows (hostname, `fabrics` as name, ip and `peerCount`, `gpus` as vendor and
name, `secretNames`, counts, `usableMemoryGb` and `reservedNowMemoryGb`: what
instances hold there now, reservations included) leave out null fields and
empty lists: a missing field is null or empty.

A failed call returns `isError: true` with `structuredContent.error`:

- **Refusals** keep their fixed message and carry `code`, a stable `reason`
  and, when it helps, a `subjectId`. The message says what to do next.
  `node_secret_set` replaces even that message with the reason, so nothing a
  procedure says can carry a secret back.
- **Invalid input** is `invalid_input` with up to 20 `issues`, each `path` and
  `message` (sensitive tools get `path` and `code` only). The text repeats
  them: `Invalid input: nodeId (nodeId is only for always-on runtimes ...).`
  (sensitive tools: `path (code)`). A message may quote part of your own
  input; a sensitive tool's input is never echoed.
- `TOO_MANY_REQUESTS` (tool rate limit, with `retryAfterSeconds`) and
  `REQUEST_ABORTED` (the request or credential went away). `BAD_REQUEST`,
  `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT` and
  `PRECONDITION_FAILED` keep the procedure's own message (sensitive tools: a
  static one). Anything else is `INTERNAL_ERROR` with a `requestId`.

No tool's arguments are logged. A tool with secret input (`node_secret_set`)
and the procedures in `SENSITIVE_INPUT_PROCEDURES` are never logged, audited
(the secret's name only) or echoed.

### Audit

Agent actions are recorded with the agent token (`agentTokenId`) or OAuth
grant (`mcpGrantId`) that made them: runtime versions and operations, node
commands, node activity (files, secrets, commands), queued commands and the
general audit log. Node commands and node activity store an HMAC of the
command text plus the program name, never the text; a queued command keeps its
text so the person can read it before pressing Run. People read them under
Activity, the node's activity, Terminals and the runtime's version history.

## Setup

Required environment:

- `DATABASE_URL`: Postgres connection string (as for the rest of the app).
- `BETTER_AUTH_SECRET`: existing app secret. The consent-reference HMAC derives
  from it, and Better Auth's JWT plugin **encrypts the private half of its
  asymmetric signing keypairs with it** (public keys are stored in JWKS;
  private key material is encrypted at rest using the secret). Consequence:
  rotating the secret does **not** revoke MCP grants — `/mcp` admission checks
  the persisted grant identity and `revokedAt`, not any derivation of the
  secret, and already-issued JWT signatures remain valid — but a rotated
  secret can **break private-key decryption for subsequent token issuance**
  until the JWKS keys are cleaned up or re-minted. Emergency revocation is the
  flag plus disconnecting connections and revoking agent tokens in
  Access → Agents, never secret rotation.
- `BETTER_AUTH_URL`: the canonical **public** origin of the server
  (for example `https://wmp.example.test`). The MCP resource URL, OAuth issuer,
  and DPoP `htu` validation are all derived from this value (see below).
- `WMP_MCP_ENABLED`: installs the Better Auth MCP/OAuth plugins and opens
  the MCP surface. Default `true`. Set `false` to close it. While it is on,
  `BETTER_AUTH_URL` must be `https`; plain `http` is accepted only on
  `localhost`, `[::1]` or `127.x.x.x` for local development. Any other `http`
  origin (for example a LAN address) makes the server and `pnpm doctor:app`
  refuse to start, naming both fixes.

Optional:

- `CORS_ORIGIN`: browser origin on split-origin deploys. When set, it is also
  the accepted browser origin for MCP login/consent pages.
- SMTP settings: email is optional for the whole app. Without SMTP, signup and
  login work and email verification is off; with SMTP configured, verification
  is required — the MCP login page follows the same behavior because it reuses
  the standard sign-in flow.
- Rate-limit tuning: the limits are built in (`/mcp` 120 requests / 60 s,
  consent 30 / 60 s, whole-service registration 60 / 3600 s).
  `WMP_RATE_LIMIT_SCALE` (default 1, range 0.1–100) multiplies every budget;
  the windows stay fixed. See [Rate limits](#rate-limits-process-local).

The generated `.env.example` files track these keys
(`pnpm env:sync` / `pnpm env:check`); do not hand-edit them.

The MCP surface uses the Better Auth OAuth/JWKS tables plus the
application-owned `McpGrant` table. Those models are in the Prisma schema
whether or not the kill switch is off. The committed migrations create them:
`pnpm db:migrate:apply` locally, and the server applies pending migrations on
start in a deployment (`MIGRATE_ON_START`, [schema-migrations](./schema-migrations.md)).

### Flag-off behavior (emergency kill switch)

With `WMP_MCP_ENABLED=false`:

- `/mcp`, the OAuth authorization/token endpoints, the four discovery
  well-known aliases, and the MCP login/consent pages return **real 404s** for
  every HTTP method. The paths stay reserved ahead of static assets and SSR, so
  nothing falls through to the SPA shell.
- Access → Agents **stays available** (listing and revoking connections and
  agent tokens only require a normal browser session), so outstanding access
  can be killed during an emergency shutdown. New agent tokens cannot be
  created. Existing access JWTs also
  stop working immediately at the `/mcp` gate itself.

Emergency rollback is therefore: set the flag to `false` and restart. Do not
drop the OAuth/JWKS tables; they are additive.

## Canonical URL and reverse-proxy behavior

There is exactly one canonical public MCP resource URL:
`new URL("/mcp", BETTER_AUTH_URL)`. The OAuth issuer is
`new URL("/api/auth", BETTER_AUTH_URL)`.

The same issuer also serves the separate model-API resource
`new URL("/v1", BETTER_AUTH_URL)` for the built-in `cockpit-code` client only,
with `models:invoke offline_access`. Tokens are isolated in both directions:
model tokens cannot use `/mcp`, and MCP tokens cannot use `/v1`. The MCP resource
keeps its **72-hour** rolling refresh inactivity window; the model resource uses
30 days and its own pool/expiry consent. See [Model API login](model-api-login.md)
and `/.well-known/wsmp-model-api` for discovery and device login.

An MCP authorize request names exactly one resource (`<origin>/mcp`), and an MCP refresh may
name only that resource. A refresh token stored with any other resource set is refused with
`invalid_grant`. Before the model-API login existed, a client could ask for several resources
at once; such MCP clients must log in again once after the upgrade.

Because the server may sit behind TLS-terminating proxies, every MCP OAuth
request (discovery aliases, `/api/auth/oauth2/*`, JWKS, and `/mcp`) is first
rebuilt onto the configured canonical origin:

- The raw `Host` header must be singular and equal the canonical host
  (case-insensitive), or be a member of a small trusted-ingress allowlist that
  is an empty, frozen code constant by default. With an allowlisted direct
  `Host`, exactly one `X-Forwarded-Host` equal to the canonical host is
  required; surrounding ASCII spaces/tabs on the forwarded value are stripped
  before the comparison, while Unicode whitespace padding and comma-ambiguous
  (multi-value) forwarded values are rejected. With the canonical direct
  `Host`, forwarding headers are ignored entirely and have no effect —
  spoofed `X-Forwarded-Host`/`X-Forwarded-Proto` cannot influence the result.
- When `Origin` is present it must be strictly well-formed and match the
  configured web origin (`CORS_ORIGIN` when set, else `BETTER_AUTH_URL`) or the
  server origin.
- The canonical scheme and host always come from `BETTER_AUTH_URL`, never from
  the request. DPoP `htu` validation therefore checks proofs against the
  canonical public URL, so TLS termination in front of the app does not break
  sender-constrained clients.
- Forwarding and hop-by-hop headers are dropped from the rebuilt request —
  including every header nominated by `Connection` — while method, path,
  query, body, `Authorization`, and the allowed `Origin` are preserved.

Servers behind a proxy must preserve `Host` (or configure the ingress so
the direct host is allowlisted and `X-Forwarded-Host` is exactly the canonical
public host).

## Client registration (CIMD + dynamic registration)

Two registration paths are enabled (CIMD = **Client ID Metadata Document**):

- **CIMD first-use registration**: a client publishes its metadata document
  over HTTPS; on first use the server fetches it through Better Auth's
  hardened transport (resolve-once DNS validation, public-address checks,
  connection pinning, TLS hostname validation, byte/time limits, redirect
  refusal) and registers the client. The CIMD path is pinned to the MCP
  `2026-07-28` metadata profile.
- **Dynamic Client Registration (RFC 7591)**: advertised in discovery
  metadata via `registration_endpoint` (`…/oauth2/register`). Unauthenticated
  initial registration is enabled as well — clients such as rmcp/Grok
  register without an initial client credential. PKCE is still required for
  public clients (`clientRegistrationRequirePKCE`), registration scope
  ceilings still cap what a registered client may declare, and user-facing
  OAuth client/resource CRUD is denied entirely.
- Registration scope ceiling: `mcp:read`, the six fine scopes listed below
  and `offline_access`. DCR registers exactly the requested scopes, without
  expanding them; an absent, empty or whitespace-only `scope` registers the
  whole ceiling, so a client that follows the `/mcp` challenge reaches consent.
  CIMD registration uses the complete ceiling. Registered capabilities are not
  authorization: scopes still require validation and consent at authorize time.
- DCR narrowing is not atomic. Better Auth 1.7.29 stores a new DCR client with
  the whole ceiling and only then lets wsmp narrow it to the requested scopes.
  If that update fails, wsmp deletes the client and its resource links and
  answers HTTP 500 without a `client_id` or secret. A crash between the two
  writes, or a failed update whose client deletion fails too (the deletion is
  best effort), leaves a client with the whole ceiling behind. Its `client_id` (32 random letters) and secret were
  never returned. Using it would still need a person's consent, which shows
  the scopes requested at authorize, and PKCE. It has no owner, consent or
  tokens, so the cleanup sweep deletes it 24 hours after creation (see
  [Retention and cleanup](#retention-and-cleanup)). This window is accepted
  until Better Auth offers a way to store the requested scopes in its own
  write.
- Grant types are limited to `authorization_code` and `refresh_token`.
  `client_credentials` is never enabled (tools are user-bound).

The two paths differ in client identity: a CIMD client's `client_id` IS its
metadata URL; a DCR response returns a GENERATED `client_id` that the client
must use in every subsequent OAuth request (see the client examples).

Registration is not a client allowlist; a production cohort would be a
separate policy change.

## Protocol and transport

- Endpoint: `POST /mcp` only. Other methods (`GET`, `DELETE`, etc.) get `405`
  with `Allow: POST` before authentication.
- Built on the official MCP SDK v2 server (`@modelcontextprotocol/server`) with
  `2026-07-28` as the primary protocol (`responseMode: "json"`,
  `maxSubscriptions: 0` — no subscriptions, no mid-call notifications) and
  stateless `2025-06-18` Streamable HTTP compatibility (`legacy: "stateless"`,
  15 s SSE keep-alive for long tool calls). Protocol and security integration
  tests cover the legacy request path.
- Single JSON-RPC message per request: JSON-RPC batch arrays are rejected with
  HTTP 400 (`-32600`) on both protocols so every HTTP request maps to at most
  one call under the IP and identity rate limits.
- Stateless on both protocols: there is no MCP session ID, session header, or
  sticky routing. A fresh SDK server instance is created per request and torn
  down by the SDK when the exchange completes (or when a legacy SSE stream
  finishes, cancels, or aborts).
- Request bodies are capped at 1 MB (enforced at both the route body-limit
  middleware and the transport's `maxRequestBodySize`).
- Only `Authorization: Bearer` and `Authorization: DPoP` authenticate `/mcp`;
  browser cookies never do.
- Shutdown is bounded and ordered: on SIGTERM/SIGINT, periodic jobs stop and
  in-flight HTTP requests **drain first** (ordinary work may continue during
  the drain); the MCP admission gate then closes — new `/mcp` admissions get
  503 from that moment and outstanding admitted exchanges (including in-flight
  legacy SSE streams) are aborted — and gate closure is what arms the database
  shutdown fence (new DB work through the shared client is rejected from that
  point, before Prisma disconnects). Explicitly permitted durable cleanup
  (capacity-lease release and waiter terminalization) is exempt from the fence
  and still runs after fencing.

Live installed-client verification passed with Codex 0.172.0 (MCP protocol
2025-06-18) and Claude Code 2.1.332 (MCP protocol 2026-07-28): OAuth consent
and exchange, persisted `nodes_get` retrieval, allowlist narrowing, grant
revocation (403), and unauthenticated rejection (401/405).

## Scopes

Agent tokens and OAuth grants share seven agent scopes. `read` is required;
requests to create or edit access without it are refused.

| Agent scope | Tools |
| --- | --- |
| `read` | `nodes_get`, `runtimes_get`, `pools_get`, `profiles_get`, `providers_get`, `requests_list`, `metrics_query` |
| `pools` | `pool_create`, `pool_update`, `pool_delete` |
| `runtimes` | `runtime_create`, `runtime_update`, `runtime_delete`, `runtime_start`, `runtime_stop`, `profile_save`, `profile_apply`, `profile_delete` |
| `nodes:manage` | `node_update`, `node_delete`, `node_secret_set` |
| `commands` | `node_command_run`, `node_command_get`, `node_command_queue_for_user` |
| `files` | `node_file_read`, `node_file_write`, `node_file_edit` |
| `models:test` | `model_test` |

Scopes select tools, not a sandbox for the code those tools can run. On Full
control nodes, `runtimes` allows arbitrary shell commands in runtime definitions
(including prepare, start, stop, status and health commands) and use of named
node secrets through `launch.secrets` and address authentication or headers.
An agent cannot retrieve stored secret values through the secret API, but code
it runs with a bound secret can read and send that value. `nodes:manage` allows
shell metric commands through `node_update.metricCommands`, as well as node
changes, offline deletion and secret management. These execution paths do not
require `commands` or `files`; the daemon account's host permissions apply.

The **Run models** access preset grants `read`, `pools`, `runtimes` and
`models:test`. It therefore includes runtime shell execution and node-secret
use on Full control nodes, even though it does not grant the one-off command,
file or node-management tools. Choose **Read only** to observe without changing
anything, and restrict allowed nodes when granting execution access. Runtime
presets are editable starting points, not command restrictions.

### Allowed nodes

`nodeIds: null` means every node the credential's user owns, now and in the
future. A list allows only those owned nodes; `[]` allows no nodes. Selecting
another user's node is refused. A shared pool or runtime definition never
changes node ownership or extends this list.

The allowlist applies to node details and changes, commands, files, secrets,
metrics, request logs, pool member changes and contributions, runtime placement
and lifecycle actions, and profile changes. A direct lookup outside it answers
like an unknown node or target. Automatic placement
considers only allowed, owned nodes. A runtime or profile action that requires
a disallowed node is refused, including a restart involving that node.
`nodes_get` lists only allowed nodes; runtime instance rows, profile node rows,
pool `runsOn` entries for your own nodes, and node metric groups are filtered.
`requests_list` omits requests served on your own disallowed nodes, or by a
hidden instance (below) on any node, including when filtering by runtime or
version; an explicit disallowed or unknown node filter with a restricted
allowlist answers not found. Requests served on other people's nodes remain,
with the existing placement redaction for their pools, and so do requests that
never reached a node or instance. Pool `runsOn` entries for other people's nodes
also remain.

Counts and traffic exclude your own disallowed nodes. A **hidden instance** is
one whose runtime is bound to such a node or that has any rank or reservation
on one; it is hidden as a whole, by the same rule everywhere. It is excluded
from runtime summaries, pool member counts, status, health and load, profile
running counts, and allowed-node instance and held resource counts. Pool
`traffic24h` (requests, errors and sparkline), member p95 latency and traffic
shares, request metrics and engine load in `metrics_query`, and `requests_list`
exclude requests served on those nodes and requests a hidden instance served,
even when its head on an allowed node served them. The shares of the visible
members still add up to 1. A row that names no instance, or one whose runtime
has since been deleted, is judged by its node only. An instance is judged by
the ranks, reservations and binding it has now: after a restart moves its last
reservation off a disallowed node and the replaced reservation rows are gone,
traffic it served on an allowed node earlier counts as visible again. Fabric peer counts exclude
those nodes too. Desired counts, configured limits and sharing counts remain
configuration or account metadata. People and agents with `nodeIds: null` keep the full view;
other owners' hardware keeps its existing visibility and redaction rules.

Adding, contributing, changing or removing a member backed by your own runtime,
withdrawing that contribution, or setting model capabilities is refused if the
runtime is bound to or running on a disallowed node. Dropping a member during
`pool_update` and deleting a pool that still contains such a member are refused
too, as not found. Deleting a runtime also requires its nodes to be allowed.
A pool owner can still remove another person's contribution under the existing
pool permissions.

### OAuth scopes

- `mcp:read` is the required baseline for `/mcp` admission.
- Fine scopes add their matching permissions: `mcp:pools`, `mcp:runtimes`,
  `mcp:nodes:manage`, `mcp:commands`, `mcp:files`, `mcp:models:test`.
- `offline_access` permits background renewal, not additional tools.

An OAuth request uses the intersection of the grant's current agent scopes
and the access token's OAuth scopes. The grant supplies the node allowlist.
A token cannot exceed the person's grant, and a grant edit cannot make a token
exceed its OAuth scopes.

The unauthenticated `/mcp` challenge's `scope` and protected-resource metadata's
`scopes_supported` list `mcp:read` plus all six fine scopes. The issuer's
`scopes_supported` also includes `offline_access`. Better Auth currently shares the
advertised scope list between issuer and protected-resource metadata, so the issuer
does not advertise the separate `models:invoke` scope it issues to the built-in
`cockpit-code` client. Model clients discover that scope through
`/.well-known/wsmp-model-api`. Scope names are case-sensitive.

The removed `mcp:write` scope is refused with HTTP 400 `invalid_scope` at
authorize (GET or POST), token requests and dynamic client registration;
CIMD metadata naming it is refused too. Request `mcp:read` plus the fine scopes
you need. See [Upgrading](../UPGRADING.md#agent-access) for stored-scope conversion
and the one-time refresh of pre-upgrade access tokens.

At the authorization endpoint, a missing or blank `scope` is rejected locally
with a non-redirecting OAuth `invalid_scope` error. For a missing `scope`,
Better Auth 1.7.29 would otherwise request every scope stored on the client
(better-auth#12194), which for a client registered without `scope` is the whole
ceiling; refusing a blank one is wsmp's own rule. The server refuses it before Better Auth sees it, and the provider's
scope policy refuses it again for any internal dispatch, including a resumed
sign-in or consent whose signed request has no scope. A request naming some
scopes gets at most those: consent and refresh can only narrow them, and a code
exchange ignores a `scope` parameter. The removed scope gets the
same local response, with guidance listing the supported fine scopes. The
requested `resource` must be exactly one known resource: MCP clients use the
canonical `/mcp` URL; only the built-in `cockpit-code` client can use `/v1`.
Missing, mixed or disallowed resources are rejected locally with `invalid_target`. Neither check uses or redirects to
a caller-supplied redirect URI. Other well-formed requests are forwarded to
Better Auth for client/redirect validation.

### Consent and editing

- **Consent page.** The person chooses permissions within the approved OAuth
  ceiling and all owned nodes or a selected list. Read is fixed; the default
  is read only and all owned nodes. The choice travels as `scopes` (agent wire
  names) and `nodeIds` in `POST /api/auth/oauth2/consent`, with `accept` and the
  signed `oauth_query`, behind the cookie session and origin check. Absent
  fields default to `["read"]` and `null`. Unknown scopes, a set without
  `read`, scopes above the OAuth ceiling and unowned nodes are refused before
  a code is issued. Client URL parameters cannot choose these permissions.
  The choice is recorded on the exact grant generation before the response
  reaches the browser. If recording fails, the code is withheld (500) and the
  remembered approval is forgotten, so the next authorize asks again.
  Concurrent grant changes are retried against the fresh row.
- **Access → Agents.** A person can edit scopes and allowed nodes for both
  OAuth connections (`access.oauthGrants.setAccess`) and agent tokens
  (`access.agentTokens.setAccess`). These are human procedures requiring a
  cookie session and verified CSRF header. OAuth choices are limited to
  `availableScopes`, derived from that connection generation's remembered
  approval; reconnect requesting additional OAuth scopes to expand that ceiling.
  The editor warns before saving a narrower scope set or node allowlist.
  Broader access applies on the next request. See
  [Grants and revocation](#grants-and-revocation) for narrowing and cancellation.

## Login, consent, and scope step-up

The authorization flow uses Better Auth's signed OAuth transaction
(`oauth_query`) end to end:

- `/{lang}/mcp-login` — the MCP sign-in page. It shares the standard sign-in
  component (email/password, social, email OTP, TOTP/2FA) and shows
  display-safe requesting-client data fetched pre-login through a signed
  transaction. If the current session's grant generation has been revoked, the
  page offers "Sign in again to reauthorize": signing out (preserving the
  signed query) and signing in again creates a new session-derived grant
  generation that requires fresh consent.
- `/{lang}/mcp-consent` — the consent page. It shows the requesting client,
  the requested OAuth scopes, permission choices and allowed nodes (see
  [Scopes](#scopes)), with Authorize and Deny. First use always prompts;
  expanded OAuth scopes (for example adding `mcp:commands` to `mcp:read`)
  prompt again for the full requested set, and the chosen permissions and
  nodes replace the grant's access. A remembered consent is reused only when
  the client, the user, the session-derived reference, the requested scopes
  (every requested scope must be inside the remembered set), and the requested
  resources all match the stored consent row — and an explicit `prompt=consent`
  overrides reuse and forces the page (whose choice again replaces access).
  A reused consent never changes access: re-authorization keeps the permissions
  and nodes the person last chose on the page or in Access → Agents. Denial is
  honored: the consent endpoint answers HTTP 200 `{redirect: true, url}` pointing at the validated callback
  with `error=access_denied` — no code and no grant are minted. The page
  explains `offline_access` (background renewal, 72-hour inactivity expiry,
  revocable in Access → Agents). Remote client logos are never
  fetched or rendered.
- Tampered, expired, or unsigned OAuth queries fail closed.

These pages are excluded from SEO discovery and return real 404s while the
flag is off.

## Tokens: access JWTs, rolling refresh, and the 30-second retry window

- Access tokens are self-contained, resource-bound JWTs valid for
  **10 minutes**, audience-bound to the canonical `/mcp` resource.
- Refresh tokens rotate on **every** successful refresh. The refresh family
  expires after **72 hours of inactivity** — the clock rolls forward on each
  rotation, so an actively used client never expires.
- Better Auth retains a **30-second retry window**: a retried refresh within
  30 seconds of a rotation returns the cached response instead of failing as a
  replay. This tolerates lost-response retries. The window cannot restore a
  revoked grant's access (a cached response's access token still dies at the
  live `/mcp` grant check), and presenting the revoked **current** refresh
  token fails and deletes the whole refresh family — see
  [Grants and revocation](#grants-and-revocation) for both post-revoke
  branches.

## Grants and revocation

Every OAuth access JWT carries a private `mcp_grant_id` claim bound to an
application-owned `McpGrant` generation keyed by
`(userId, clientId, referenceId)`, where the reference is an HMAC of the
consenting session and the validated client. Each grant stores agent scopes
and the node allowlist (the person's consent choice, created when approval
issues its code; `read` and all owned nodes by default). Each agent token also
has its own grant, which stores its access. Every `/mcp` request loads the live
grant; OAuth access is intersected with the token's scope ceiling.

**Narrowing** means removing any scope, switching from all nodes to a list, or
removing a node from a list. Saving a narrower choice, including at renewed
consent, takes effect after the transaction commits:

- Every in-flight MCP tool call of the credential is aborted, including reads.
  A call that read access just before narrowing is aborted on registration too.
- Running node commands are cancelled when `commands` or their node is no
  longer allowed. File operations are cancelled when `files` or their node is
  no longer allowed. Other command and file work keeps its authorization.
- Pending commands queued for a person on newly disallowed nodes expire
  (`credential_lowered`); removing `commands` expires all of that credential's
  queued commands. Pending claim release requests are cleared when `runtimes`
  or their node is no longer allowed.
- Live scope and node checks also guard work starting during a narrowing race.
  Runtime operations already started (start, stop, restart) are not undone.
  Browser terminals belong to people, not agent credentials.

Access changes are audited in `audit_event`, actor USER, resource `mcp_grant`:
`mcp_grant.consent` for consent and `mcp_grant.access` for Access → Agents,
with the scopes and node list before and after. Cancellation cannot remove
persistence installed by commands (see
[Commands versus runtimes](#commands-versus-runtimes)).

The grant must remain active:

- **Disconnecting** a connection (Access → Agents, `access.oauthGrants.revoke`)
  tombstones the grant, marks the client's refresh and access token rows for
  that person revoked (rows are not deleted, so replay evidence survives until
  the retention cleanup), deletes the remembered consent so reconnecting asks
  again. It also aborts the grant's in-flight tool calls, cancels its running
  node commands and file operations, expires the commands it queued for a
  person, and clears pending claim release requests. Pending authorization
  codes for that client and user are swept in a separate transaction; a
  conflict asks the person to retry without undoing token revocation.
- **Refresh** requires the exact grant generation to remain active. A revoked
  generation can never refresh again.
- **Self-contained JWTs** cannot be deleted server-side. Their residual
  lifetime is at most 10 minutes, and the live per-request grant check makes a
  token from a tombstoned generation unusable at `/mcp` immediately.
- Within the 30-second retry window, retrying the **rotated (cached) ancestor**
  refresh token after a disconnect returns the byte-identical cached token
  pair, while that cached access token gets 403 at `/mcp` — cached delivery,
  not restored authorization. Presenting the revoked **current** refresh token
  fails and deletes the whole refresh family.
- A new browser session (a new reference) can authorize again and requires
  fresh consent.
- Deleting the user, an active ban, or a forced-2FA requirement also fails
  live checks immediately regardless of token expiry.

## Agent tokens and connections

Access → Agents shows the MCP URL, OAuth connections (client name, redirect
host, permissions and nodes) with Edit access and Disconnect actions, and agent
tokens with Edit access and Revoke actions.

An **agent token** (`wsmp_agent_…`) is for a headless client; send it as
`Authorization: Bearer <token>` to `/mcp`. A person creates it in the browser
(`access.agentTokens.create` is a human procedure, never an MCP tool), choosing
scopes, allowed nodes and an expiry. The secret is shown once; the server keeps
a digest. Editing access does not require replacing the secret.

- The expiry must be strictly in the future and at most
  `WMP_AGENT_TOKEN_MAX_LIFETIME_DAYS` ahead (default 90, integer 1–3650).
  Existing tokens are unchanged by this setting. `null` (no expiry) is accepted
  only while `WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY` is on (its default).
  The form defaults to the smaller of 90 days and the configured maximum. It
  offers 7, 30 and 90 days within that maximum, the maximum itself, a custom
  date, and No expiry when allowed.
- Turning `WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY` off also blocks every existing
  no-expiry agent token, everywhere a token is accepted: `/mcp` answers 401
  with `WWW-Authenticate: Bearer error="invalid_token",
  error_description="mcp_pat_no_expiry_blocked"` and the same reason in the
  JSON-RPC `error.data.reason` (a revoked token, revoked grant or blocked owner
  still gets its usual refusal first); node commands and file work it
  authorized are refused at their next admission check, and running commands
  it started are ended by the command sweep. Commands it already queued for
  you stay queued: you can still run or dismiss them yourself. Blocked tokens
  are not revoked or deleted. **Access → Agents** shows them as **Blocked by
  policy**, and turning the flag back on makes them work again. Dated tokens,
  API keys and OAuth connections are unaffected. The flag is read at startup,
  so a change takes a restart; during a rolling deploy, instances on the old
  and new setting can briefly disagree.
- A person may hold at most 10 active tokens (blocked no-expiry tokens
  count); revoke one before creating another.
- Revoking a token aborts its in-flight tool calls, cancels its running node
  commands and expires the commands it queued. Expired and revoked tokens fail
  at `/mcp` like unknown ones.
- Tokens cannot be created while MCP is turned off; listing and revoking stay
  available.

## DPoP (optional, preferred)

DPoP is advertised in discovery metadata and validated when used, but is not
mandatory:

- Bearer clients remain fully accepted.
- A client that wants sender-constrained tokens opts in at registration with
  `dpop_bound_access_tokens: true` (recommended — see the client example
  below). Its token-endpoint requests (code exchange and every refresh) and
  every `/mcp` request then require valid DPoP proofs: correct `ath`
  (access-token hash, `/mcp` only), `htu` (the **token-endpoint URL** at the
  token endpoint, the **canonical public `/mcp` URL** at `/mcp` — TLS
  termination does not break it), method, key, expiry, and replay protection.
- Presenting a DPoP scheme against a non-bound token is rejected.

## Retention and cleanup

A cleanup job runs once at startup and hourly while `WMP_MCP_ENABLED` is on
(interval and cutoffs are code constants). **With the flag off the job is not
scheduled at all**: rolling the flag back stops the sweeps, and re-enabling it
starts an immediate sweep that will remove artifacts already past eligibility
(there is no catch-up deferral).

- Rotated refresh-token family rows are retained until expiry so replay and
  family-invalidation evidence is not removed early.
- **Unclaimed dynamic registrations are deleted 24 hours after CREATION**
  (this clock runs from creation, unlike the token grace below, which runs
  from expiry): an RFC 7591 registration with no user/reference owner and no
  consent, access-token, or refresh rows is an abandoned registration and is
  removed by the sweep. CIMD clients (`clientDiscoveryId` set) are exempt.
  An unused DCR-only registration can therefore disappear a day after it was
  created — re-register if that happens.
- The 24-hour audit grace runs **from artifact expiry** (a row becomes
  eligible 24 hours after it expired — not from rollback or revocation).
  After grace, expired access/refresh rows are removed in dependency order,
  along with expired client assertions. Batches are bounded (500 rows
  generally; authorization-code verification scans use 200; DPoP verification
  batches use the general 500-row helper) and operations are idempotent, so
  they are safe across replicas.
- DPoP verification records are swept by their exact identifier prefix plus
  expiry — these use a 1-second verifier-floor safety margin instead of the
  24-hour artifact grace. The safety invariant runs in the RETENTION
  direction: a replay reservation must REMAIN until the verifier can no
  longer accept that proof (deleting one early reopens replay); the sweep
  therefore deletes only at `expiresAt <= now - 1s`, and the hourly
  schedule can retain records well past eligibility — that is safe, only
  late. Authorization-code candidates are validated by bounded
  JSON parsing plus an exact `type === "authorization_code"` check before
  deletion — the scan does **not** match stored user/client ownership.
  Unrelated email/OTP verification records are never swept.
- Automatic CIMD-client deletion and JWKS key deletion are deliberately
  deferred pending a separately reviewed policy.

## Rate limits (process-local)

- `/mcp`: an unconditional, pre-authentication IP-keyed bucket
  (120 requests / 60 s, times `WMP_RATE_LIMIT_SCALE`), a 1 MB body cap, then — after token verification — an identity-keyed
  quota on `sub + client_id` with the same budget. Pre-auth buckets are never
  keyed by token bytes.
- Tools: some tools have a stricter per-credential limit (`runtime_start`,
  `runtime_stop` and `profile_apply` share 10 per minute; `node_command_run`
  and `node_command_queue_for_user` share 30 per minute; `model_test` with
  `bench` 2 per minute). The [coverage table](./mcp-tool-coverage.md) lists
  them. A limited call fails with `TOO_MANY_REQUESTS` and `retryAfterSeconds`.
- MCP OAuth endpoints (authorize, consent, continue, token, revoke,
  public-client, public-client-prelogin, JWKS) use an exact method+path
  allowlist with a protocol bucket and a tighter **user-keyed** bucket for the
  consent/continue forms (keyed by the signed-in `session.user.id`, with an
  IP fallback when no session is resolved — the budget is shared across all
  of that user's sessions; consent/continue consume only this tighter bucket,
  not both). Small form-body caps run before the limiters. Everything else
  under `/api/auth/*` keeps the general auth limiter.
- The RFC 7591 register endpoint has its own **whole-service** bucket
  (60 requests / 3600 s, times `WMP_RATE_LIMIT_SCALE`) keyed globally rather than by IP — DCR is
  intentionally unauthenticated, so an IP key would let rotating source
  addresses persist unbounded OAuth client rows. It runs before the general
  auth limiter on that path.
- **All limits are process-local and in-memory**: counters reset on process
  restart, and clients exceeding a bucket get `429` with a `Retry-After`
  header. Statelessness removes session affinity, not the need for
  distributed limiting: the documented ceilings assume a **single-process
  server** — when replicas scale horizontally, every in-memory ceiling
  effectively multiplies by the replica count, so arrange shared enforcement
  before relying on fleet-wide ceilings. Distributed rate limiting is out of
  scope for this release.
- The node relay (`/api/cli/ws`) has its own buckets, apart from sign-in:
  10 authenticated connections per node per minute and 30 failed
  (unauthenticated) connections per address per minute, each then blocked for
  5 minutes (times `WMP_RATE_LIMIT_SCALE`). Only failed connections count
  against an address.

## Client examples

### Discovery — two document types, four paths

There are **two distinct metadata documents**, each served at two paths:

- **RFC 9728 protected-resource metadata** (the `/mcp` resource):
  `/.well-known/oauth-protected-resource` and
  `/.well-known/oauth-protected-resource/mcp`. Fields: `resource` (the
  canonical `/mcp` URL), `authorization_servers`, `bearer_methods_supported`,
  `dpop_signing_alg_values_supported`, `scopes_supported` (`mcp:read` plus
  `mcp:pools`, `mcp:runtimes`, `mcp:nodes:manage`, `mcp:commands`, `mcp:files`,
  `mcp:models:test`; `offline_access` is authorization-server-only).
- **RFC 8414 authorization-server metadata** (the OAuth issuer):
  `/.well-known/oauth-authorization-server/api/auth` and
  `/api/auth/.well-known/oauth-authorization-server`. Fields: `issuer`,
  `authorization_endpoint`, `token_endpoint`, `jwks_uri`, scopes (including
  `offline_access`), DPoP algorithms, the CIMD advertisement
  (`client_id_metadata_document_supported`), and the RFC 7591
  `registration_endpoint` (`…/oauth2/register`).

These are different documents, not aliases of each other. GET returns the
metadata; HEAD returns the same status/headers without a body; other methods
get `405 Allow: GET, HEAD`.

### Publishing CIMD metadata

A CIMD client publishes a metadata document at a **public HTTPS URL, and the
`client_id` IS that URL** — it is a required field and must exactly equal the
document's own address. The installed validator rejects `http://` metadata
URLs, private/loopback HTTPS hosts, URLs without an explicit path component,
fragments, and embedded credentials. (This is separate from **redirect
callbacks** — loopback callbacks like `http://127.0.0.1:8765/callback` are
permitted — and from the local **server origin**, which may be a loopback
`BETTER_AUTH_URL` in development. Only the *hosted metadata document* must be
public HTTPS.)

```json
{
  "client_id": "https://client.example.test/wmp-agent/client.json",
  "client_name": "My WMP agent",
  "redirect_uris": ["http://127.0.0.1:8765/callback"],
  "grant_types": ["authorization_code", "refresh_token"],
  "scope": "mcp:read mcp:pools mcp:runtimes mcp:nodes:manage mcp:commands mcp:files mcp:models:test offline_access",
  "dpop_bound_access_tokens": true
}
```

On first use the server fetches this document through Better Auth's hardened
transport (see [Client registration](#client-registration-cimd--dynamic-registration))
and registers the client; `client_id` in every OAuth request below is the
metadata URL itself.

A client that prefers RFC 7591 dynamic registration instead POSTs to the
advertised `registration_endpoint` (`POST /api/auth/oauth2/register`). The
DCR request is NOT the CIMD document above posted as-is — that returns
`400 invalid_redirect_uri` for a loopback public client. Adapt it: add
`"application_type": "native"` and `"token_endpoint_auth_method": "none"`
(keep the same `redirect_uris`, grant types, scope, and
`dpop_bound_access_tokens`), and expect a `201` response whose `client_id`
is a GENERATED identifier — use THAT `client_id` (not any URL) in every
OAuth request below.

### Wire sequence (Bearer or DPoP client)

Let `ISSUER` = `<BETTER_AUTH_URL>/api/auth` and `RESOURCE` =
`<BETTER_AUTH_URL>/mcp`.

1. **Authorize** (browser) — direct the user to
   `GET {ISSUER}/oauth2/authorize?` with: `response_type=code`,
   `client_id=<metadata URL>`, `redirect_uri`, **PKCE** (`code_challenge` =
   base64url(SHA-256(verifier)), `code_challenge_method=S256` — required for
   public clients and the only supported method), `scope` (include
   `offline_access` for refresh tokens), `resource=<{RESOURCE}>` (required —
   requests without the canonical resource are rejected locally with
   `invalid_target`), and a `state`. After login and consent the callback
   receives `code` + `state` (+ `iss`).
2. **Code exchange** — `POST {ISSUER}/oauth2/token`
   (`application/x-www-form-urlencoded`):

   ```
   grant_type=authorization_code
   client_id=<metadata URL>
   code=<code>
   redirect_uri=<same as above>
   code_verifier=<PKCE verifier>
   ```

   The response carries `access_token` (a 10-minute JWT), `refresh_token`,
   and `token_type` (`Bearer`, or `DPoP` for bound clients).
3. **Refresh** — same endpoint:

   ```
   grant_type=refresh_token
   client_id=<metadata URL>
   refresh_token=<current refresh token>
   ```

   Refresh tokens rotate on every refresh; within 30 seconds of a rotation a
   retried (rotated) token returns the cached pair. After a revocation the
   window still delivers the cached pair for the rotated ancestor (cached
   delivery only — that access token fails at `/mcp`), while presenting the
   revoked **current** token fails and deletes the whole refresh family
   (see [Grants and revocation](#grants-and-revocation)).
4. **Tool call** — `POST /mcp` (one JSON-RPC message per request; JSON-RPC
   batch arrays are rejected with HTTP 400 `-32600`). The primary `2026-07-28`
   wire requires header/body agreement: `MCP-Protocol-Version` must repeat the
   `_meta` protocol version, `Mcp-Method` must repeat the body `method`, and
   `Mcp-Name` must repeat `params.name` when present (a missing or mismatched
   header fails with `-32020`). `params._meta` carries the protocol version,
   client info, and capabilities:

   ```
   POST /mcp HTTP/1.1
   Host: <canonical host>
   Content-Type: application/json
   Accept: application/json
   Authorization: Bearer <access JWT>
   MCP-Protocol-Version: 2026-07-28
   Mcp-Method: tools/call
   Mcp-Name: pools_get

   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "tools/call",
     "params": {
       "name": "pools_get",
       "arguments": {},
       "_meta": {
         "io.modelcontextprotocol/protocolVersion": "2026-07-28",
         "io.modelcontextprotocol/clientInfo": { "name": "my-agent", "version": "1.0.0" },
         "io.modelcontextprotocol/clientCapabilities": {}
       }
     }
   }
   ```

   Stateless `2025-06-18` requests are also accepted over `POST /mcp` with
   `Accept: application/json, text/event-stream` (`initialize` →
   `notifications/initialized` → `tools/list` / `tools/call`), with no session
   headers and the same authentication, scope, node-allowlist, rate-limit, and
   single-message (no batching) rules.

### DPoP-preferred client (sender-constrained tokens)

Register with `dpop_bound_access_tokens: true` (as above). Generate an
asymmetric keypair (e.g. **ES256**/P-256; the advertised algorithms include
ES256), compute its RFC 7638 JWK thumbprint, and send a fresh RFC 9449 DPoP
proof JWT in a `DPoP` header on **every token-endpoint and `/mcp` request**:

- Proof header: `{ "typ": "dpop+jwt", "alg": "ES256", "jwk": <PUBLIC jwk> }`;
  payload `{ "htm": "POST", "htu": <URL>, "jti": <unique>, "iat": <now>,
  "ath": <base64url(SHA-256(access token)) — /mcp requests only> }`.
- **htu differs by endpoint**: at the **token endpoint** the proof's `htu` is
  the token-endpoint URL (`{ISSUER}/oauth2/token`); at **/mcp** it is the
  canonical `/mcp` URL. A proof naming the other endpoint is rejected.
- Token requests carry `Authorization: DPoP <access JWT>` only at `/mcp`; the
  token endpoint itself just needs the `DPoP` proof header (exchange and every
  refresh both require it for bound clients).
- A successful exchange/refresh returns `token_type: "DPoP"` and binds the
  key thumbprint into the token's `cnf.jkt`; every subsequent `/mcp` request
  must present a valid proof from that same key (correct `ath`, `htu`, `htm`,
  fresh `jti`, unexpired).
- Failure modes: a missing/invalid proof at the **token endpoint** is
  `400 invalid_dpop_proof`; a missing/invalid proof (or a `Bearer` scheme on
  a bound token) at **/mcp** is a `401` with a `WWW-Authenticate: DPoP`
  challenge.

### Notes

- `dpop_bound_access_tokens: true` is the recommended shape (sender-constrained
  tokens); omit it for a plain Bearer client — Bearer clients remain fully
  accepted.
- Public clients must use PKCE (the server requires it; S256 only).
- The MCP endpoint URL is the canonical `RESOURCE` above; every request
  needs the explicit canonical `Host` header when behind a proxy (see
  [Canonical URL](#canonical-url-and-reverse-proxy-behavior)).

## Better Auth bump checklist

When bumping the Better Auth family (`better-auth`, `@better-auth/mcp`,
`@better-auth/oauth-provider`, `@better-auth/cimd`), re-verify:

1. **Package alignment** — one compatible family version across core and
   plugins (`pnpm why better-auth`); re-check the Kysely pin.
2. **Generated OAuth and TwoFactor schema** — regenerate the schema from the
   new plugin output and reconcile against `packages/db/prisma/schema/auth.prisma`
   (the schema suite derives expected fields from the installed plugins and
   pins the deviation set, including `OauthResource.allowedScopes Json?`).
3. **SDK protocol version** — the MCP server SDK v2 package and its
   `legacy: "stateless"` / `responseMode: "json"` / `maxSubscriptions: 0` /
   `maxRequestBodySize` (1 MiB) / `keepAliveMs` (15 s) options, JSON-RPC batch
   rejection, handler-owned teardown, and SSE streaming admission-gate lifetime.
4. **Discovery aliases** — the four well-known paths still served natively by
   the plugins; the RFC 7591 `registration_endpoint` still advertised.
5. **`oauthProviderClient` signed state** — `oauth_query` still carries the
   signed transaction through sign-in, 2FA, consent, and continuation.
6. **Consent behavior** — first-use and expanded-scope (full-set re-prompt)
   consent, remembered consent, denial, and the prelogin endpoint's
   signature requirements.
7. **JWT claim / `AuthInfo` mapping** — the `extensions[].claims.accessToken`
   hook surface and `referenceId` forwarding at exchange, refresh, and
   introspection.
8. **DPoP and proxy validation** — `requireMcpAuth` options, the DB-backed
   replay store, and `htu` derivation against the canonical URL behind TLS
   termination.
9. **Refresh rotation/reuse** — rotation on every refresh, the 72-hour rolling
   inactivity expiry, and the 30-second cached-retry window semantics.
10. **Native endpoint limits** — the provider's own per-endpoint limits on
    token, authorize, introspect, revoke, and userinfo, and how they compose
    with the app's MCP OAuth limiter allowlist.
11. **Device flow** — device authorization is limited to the built-in
    `cockpit-code` model-API client, requires human approval and respects the
    admin Device login switch. MCP registration remains code/refresh only.
12. **JWT revocation latency** — the residual ≤ 10-minute access-token
    lifetime and the live `/mcp` grant check remain the only revocation
    latency bounds; confirm no new server-side JWT denylist assumption.

## Manual MCP Inspector smoke checklist

Operator procedure, not a unit test. Run against a server that leaves
`WMP_MCP_ENABLED` at its default of true:

1. Discovery — all four well-known aliases return metadata; the RFC 7591
   `registration_endpoint` is advertised.
2. CIMD — first-use client registration from a published metadata URL.
3. Login with 2FA.
4. Consent including `offline_access`.
5. Read — a read tool succeeds.
6. Scope denial / expansion — a connection with only `read` lists only the
   read tools; `pool_create` answers as unknown even with `mcp:pools` on its
   token. Add `pools` in Access → Agents and repeat; remove it and the next
   call answers as unknown. A token with only `mcp:read` must still lack pool
   writes after a grant expansion. Remove a node and check lookups, placement,
   counts and traffic exclude it, and member removals and pool deletion refuse
   runtimes bound to or running on it.
7. Confirmation denial / success (agent token with `pools`) — `pool_delete`
   without `confirm`, then with `confirm: "DELETE"`.
8. Refresh rotation and retry — tokens rotate; a retried refresh within the
   window returns the cached response.
9. Access → Agents lists connections and tokens; edit scopes and nodes for
   each, then disconnect or revoke. Narrow during a long read and a command:
   both MCP calls abort; node command cleanup follows its remaining access.
10. Post-revoke refresh, both branches — ORDER MATTERS: within the
    30-second window, first retry the **rotated ancestor** (it returns the
    cached pair whose access token gets 403 at `/mcp` — cached delivery, not
    restored authorization); only THEN present the revoked **current**
    refresh token (rejected, and it wipes the whole refresh family — doing
    this first makes the cached branch unobservable).
11. Reauthorization — sign in again after revocation; fresh consent required.
12. Wrong-resource denial — a token for a foreign resource/audience is
    rejected.
13. Bearer / DPoP interoperability — a plain Bearer client works; a
    DPoP-bound client's proofs validate (and a bad proof fails).
