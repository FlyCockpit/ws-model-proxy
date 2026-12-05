<!-- GENERATED FILE — DO NOT EDIT.
     Edit AGENTS.md, then run `cargo xtask sync-docs`. -->

# CLI Agent & Contributor Guide

This file covers the Rust CLI under `apps/cli`. The repo-root `AGENTS.md` still applies; use this file for CLI-specific conventions.

`CLAUDE.md` and `.cursorrules` are generated mirrors of this file.
Edit `AGENTS.md`, then run `cargo xtask sync-docs`. CI fails if the mirrors drift.

## What This Is

The Rust command-line relay client for WS Model Proxy. The `wsmp` CLI enrolls a machine as a node of the web app, keeps the outbound websocket relay connected, relays requests to the model servers on the machine, and runs the runtimes, commands, file operations and terminals the server sends (as the node's trust allows).

## Orientation

| Path | What's there |
| ---- | ------------ |
| `src/lib.rs` | Shared implementation modules used by the binary and tests. |
| `src/main.rs` | Entry point: parse arguments, initialize logging, dispatch, map errors to exit codes. |
| `src/<layer>/` | The crate's layers, each using only the ones below it: `app`, `relay`, `services`, `host`, `node`, `process`, `wire`, plus crate-root leaves (`paths`, `slug`, `time`, `tls`, `exit`, `display_escape`; see `src/lib.rs`). |
| `src/tls.rs` | Single process-wide rustls provider (non-FIPS `aws-lc-rs` with `prefer-post-quantum`) and centralized `reqwest`, `ureq`, and `tungstenite` TLS helpers. Do not reintroduce `ring` or bypass `crate::tls`. |
| `src/app/cli.rs` | Clap argument definitions. Keep CLI shape here and command logic elsewhere. |
| `src/app/commands/` | One file per subcommand, each exposing `Args` and `run(&Args)`, grouped by role (`setup/`, `operate/`, `internal/`). |
| `src/node/config.rs` | Local JSON config (`config.json`): structs, load/save, validation. |
| `src/node/state.rs` | The stored node credential and mutable local relay state. |
| `src/relay/daemon.rs` | Foreground websocket relay session. |
| `src/host/probe.rs` | Model-list and capability probing of a runtime's endpoint. |
| `src/paths.rs` | Cross-platform config/data directories via `dirs`. |
| `src/app/logging.rs` | Tracing setup. Logs go to stderr. |
| `src/exit.rs` | Stable process exit codes. |
| `tests/cli/` | Black-box tests that run the built binary (one test binary, a module per command area). |
| `xtask/` | CLI workspace automation: `sync-docs`. |
| `wsmp-windows/` | The audited Windows FFI (control-pipe DACL and peer checks, the relay job, the terminal pseudoconsole, the runtime host's job). The only place `unsafe` is allowed. |
| `docs/` | CLI-specific error handling and release notes. |
| `tap/` | Notes for publishing the generated Homebrew formula. |

## Everyday Commands

```sh
cargo build
cargo test
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo fmt
cargo run -- config path
cargo xtask sync-docs
```

Before considering a CLI change done, run:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-targets --locked
cargo test --workspace --doc --locked
cargo xtask sync-docs --check
```

`cargo deny check` and `typos` also run in CI.

## Hard Rules

1. Do not weaken lint or CI gates to make a change pass. Fix the issue instead.
2. Do not bypass commit or CI checks with `git commit --no-verify` or force-pushing the default branch.
3. No `unsafe`; the crate forbids it. Win32 calls std cannot make safely go in `wsmp-windows/`, one documented call per `unsafe` block behind a safe function.
4. No secrets in source, tests, fixtures, docs, or commit messages.
5. Do not add dependencies casually. Prefer the standard library and explain new crates.
6. stdout is for command output only. Logs, progress, and diagnostics go to stderr.
7. No `unwrap()`, `panic!`, `todo!`, or `dbg!` in non-test code.
8. Do not run destructive shell commands or `sudo` on the user's behalf.
9. Do not create backup copies such as `.bak`, `.old`, or copied source files.

## Conventions

- Application code returns `anyhow::Result<T>`. Add context at file, network, parse, and protocol boundaries.
- Quote identifiers and paths in backticks. Keep error messages lowercase and omit trailing periods.
- Exit codes are public behavior; see `src/exit.rs` before adding or changing one.
- Any command that prints structured data should support `--json` and emit from a typed `Serialize` struct.
- Use `src/app/output.rs` for stdout writes so output behavior stays deliberate.
- Pure logic tests can live next to code under `#[cfg(test)]`; CLI behavior tests belong in `tests/`.

## Adding a Command

1. Add `src/app/commands/<role>/<name>.rs` with an `Args` type and `run(&Args) -> anyhow::Result<()>`.
2. Register the module in `src/app/commands/<role>/mod.rs`.
3. Add a variant to `Command` in `src/app/cli.rs`.
4. Add a match arm in `src/main.rs`.
5. Add focused black-box tests in the matching `tests/cli/` module when the command affects user-visible behavior.

## Releasing

Releases are handled by the root `Release` GitHub Actions workflow and `dist` (cargo-dist).

1. Bump `version` in `Cargo.toml`.
2. Merge that change to `main`.
3. Manually run the root `Release` workflow from `main` with the matching tag, for example `v1.0.1`.
4. The workflow builds all platforms, generates installers and checksums, publishes a GitHub Release, and publishes the app container to GHCR.

Cargo-dist artifact behavior lives in `dist-workspace.toml`; root release workflow owns monorepo orchestration. See `docs/releasing.md`.

## Relay protocol

Server and wsmp 1.0 speak only relay 4.0 (`ws-model-proxy.relay.v4`). Upgrade the
server and every node together when moving release lines. Optional capabilities
are advertised through hello `features` and used only when reported.

Keep the HTTP 426 refusal body keys and types (`type`, `failure`, `code`,
`message`, `supportedVersions`, `supportedSubprotocol`), with `code: "upgrade_cli"`.
Keep all five `/.well-known/wsmp` fields and their types (`serverVersion`,
`protocolVersion`, `origin`, `installScript: "/install.sh"`,
`enrollPath: "/api/node/enroll"`). Released CLIs parse these to print upgrade
instructions, so their shapes must never change. Version numbers remain
owner-only under the root rules. See [the handshake guide](docs/relay-protocol.md).
