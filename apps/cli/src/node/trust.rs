//! The node's trust: the one switch for what the server may do here.
//!
//! `config.json` `trust` is the authority (unset reads as Relay only). Rules
//! (spec §3.2, §5.6):
//! - lowering to Relay only is always allowed and sticks: `trust.lower` from
//!   the server, `wsmp trust relay`, or a hand edit the daemon picks up;
//! - raising to Full control happens only through `wsmp trust full` on a
//!   terminal, which it and the daemon's control socket refuse from any
//!   process wsmp started (`started_by_wsmp`). A hot reload never raises:
//!   the daemon writes `relay` back over a hand-edited `full`.
//! - no frame raises trust.

use anyhow::{Context, Result};

use crate::node::config::{Config, ConfigLock, Setting};
use crate::process::child_env::JOB_MARKER_ENV;
use crate::wire::protocol::frames::TrustValue;

/// The trust the daemon starts with. A frozen copy on disk means the node
/// was lowered, and only `wsmp trust full` removes it (before it writes
/// `full`), so a hand-edited `full` next to a frozen copy stays Relay only
/// and is written back.
pub fn at_startup(config: &Config) -> TrustValue {
    let frozen = crate::node::runtime_store::frozen_path()
        .map(|path| path.exists())
        .unwrap_or(true);
    if frozen {
        if config.trust == Some(TrustValue::Full) {
            tracing::warn!(
                "config.json says `full` but this node was lowered; only `wsmp trust full` raises it"
            );
            let _ = persist_relay();
        }
        return TrustValue::Relay;
    }
    config.trust.unwrap_or(TrustValue::Relay)
}

/// The trust a hot reload sees: an unreadable or unparsable config, or one
/// whose `trust` is not exactly `full`, is Relay only.
pub fn configured_on_disk() -> TrustValue {
    let raw = crate::paths::config_file()
        .ok()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    match raw.as_ref().and_then(|value| value.get("trust")) {
        Some(value) if value == "full" => TrustValue::Full,
        _ => TrustValue::Relay,
    }
}

pub fn word(trust: TrustValue) -> &'static str {
    match trust {
        TrustValue::Full => "full",
        TrustValue::Relay => "relay",
    }
}

/// Persist `trust: relay` and freeze the held definitions. The frozen copy
/// is written first (it is the marker that keeps a node lowered), then the
/// config. Idempotent: an existing frozen copy is kept.
pub fn persist_relay() -> Result<()> {
    if let Err(error) = crate::node::runtime_store::freeze() {
        // Fail closed: an empty frozen copy still marks the node lowered.
        tracing::error!(error = %format!("{error:#}"), "freezing the held definitions failed; holding none");
        crate::node::runtime_store::freeze_empty().context("marking the node lowered")?;
    }
    ConfigLock::save_setting(Setting::Trust(TrustValue::Relay))
        .context("persisting trust `relay` to the config")
}

/// A Full to Relay change: the frozen copy is today's held set, never an
/// older copy left behind.
pub fn persist_lowering() -> Result<()> {
    if let Err(error) = crate::node::runtime_store::freeze_now() {
        tracing::error!(error = %format!("{error:#}"), "freezing the held definitions failed; holding none");
        crate::node::runtime_store::freeze_empty().context("marking the node lowered")?;
    }
    persist_relay()
}

/// The trust a node is at, as `wsmp trust` reports it: Relay only whenever
/// a frozen copy exists or the config does not say `full`.
pub fn effective(config: &Config) -> TrustValue {
    let frozen = crate::node::runtime_store::frozen_path()
        .map(|path| path.exists())
        .unwrap_or(true);
    if frozen {
        TrustValue::Relay
    } else {
        config.trust.unwrap_or(TrustValue::Relay)
    }
}

/// Unfreeze, then persist `trust: full`. Only `wsmp trust full` (directly
/// when no daemon runs, else through the daemon after its peer check) calls
/// this; a failure part way leaves the node Relay only.
pub fn persist_full() -> Result<()> {
    crate::node::runtime_store::unfreeze().context("unfreezing the held definitions")?;
    save_full().context("persisting trust `full` to the config")
}

/// `trust: full` into the existing config file, under the config lock.
fn save_full() -> Result<()> {
    let lock = ConfigLock::exclusive()?;
    let mut config = Config::load_required()?;
    config.apply(Setting::Trust(TrustValue::Full));
    lock.save(&config)
}

/// Refuse `command` when a process wsmp started runs it: the commands that
/// change wsmp's own settings, credential, service, file recovery or
/// terminal approvals. The check is `self_started_by_wsmp`: the marker,
/// wsmp's cgroups, a relay among the ancestors, or a user-manager service.
/// Lowering (`wsmp trust relay`, revoking an approval) stays allowed from
/// anywhere.
pub fn refuse_in_job(command: &str) -> Result<()> {
    if let Some(reason) = self_started_by_wsmp() {
        anyhow::bail!("{}", refusal(command, reason));
    }
    Ok(())
}

/// The message for `command` refused because `reason`.
pub fn refusal(command: &str, reason: &str) -> String {
    format!("`{command}` cannot run from a command, job or terminal wsmp started ({reason})")
}

/// Refuse `command` when this process carries `WSMP_JOB`, and nothing more:
/// `wsmp run`, which the relay's own service unit starts.
pub fn refuse_marked(command: &str) -> Result<()> {
    if std::env::var_os(JOB_MARKER_ENV).is_some() {
        anyhow::bail!("`{command}` cannot run from a command, job or terminal wsmp started");
    }
    Ok(())
}

/// Why this process counts as started by wsmp, if it does: its own
/// `WSMP_JOB`, then `started_by_wsmp` on itself (no relay pid known).
///
/// Windows has no `/proc` to walk. A process in a runtime host's job is
/// refused first, relay or not: runtimes outlive the relay that started them
/// ([`wsmp_windows::in_host_job`]). Then a running relay answers, from its job
/// ([`join_relay_job`]); a relay that runs but cannot answer refuses (fail
/// closed). With no relay running, that is all there is: the relay's commands
/// and terminals died with it (kill-on-close jobs).
pub fn self_started_by_wsmp() -> Option<&'static str> {
    if std::env::var_os(JOB_MARKER_ENV).is_some() {
        return Some(STARTED);
    }
    #[cfg(unix)]
    {
        started_by_wsmp(i32::try_from(std::process::id()).unwrap_or(0), 0).err()
    }
    #[cfg(windows)]
    {
        use crate::process::control::{ControlCommand, request_if_running};
        match wsmp_windows::in_host_job(std::process::id()) {
            Ok(false) => {}
            Ok(true) => return Some(STARTED),
            Err(_) => return Some(UNCHECKED_RUNTIMES),
        }
        match request_if_running(ControlCommand::CheckCaller) {
            Ok(None) => None,
            Ok(Some(answer)) if answer.get("ok") == Some(&serde_json::Value::Bool(true)) => None,
            Ok(Some(_)) => Some(STARTED),
            Err(_) => Some(UNVERIFIED),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

const STARTED: &str = "it or a parent process belongs to wsmp";
#[cfg(windows)]
const UNVERIFIED: &str = "a relay runs here but did not confirm this process is not one of its own";
#[cfg(windows)]
const UNCHECKED_RUNTIMES: &str = "it could not be checked against the runtimes wsmp runs";
#[cfg(windows)]
const NO_RELAY_JOB: &str = "the relay could not set up the job it tells its own processes by";

/// The relay's job (Windows): everything the relay starts is in it. Set once
/// by [`join_relay_job`], at relay startup.
#[cfg(windows)]
static RELAY_JOB: std::sync::OnceLock<wsmp_windows::RelayJob> = std::sync::OnceLock::new();

/// Puts the relay in its job before it starts anything (Windows). If that
/// fails the relay still runs, but refuses every trust raise and every
/// [`ControlCommand::CheckCaller`](crate::process::control::ControlCommand) (fail
/// closed). Other platforms need no job: they walk `/proc` or `ps`.
pub fn join_relay_job() {
    #[cfg(windows)]
    match wsmp_windows::RelayJob::create_and_join() {
        Ok(job) => {
            let _ = RELAY_JOB.set(job);
        }
        Err(error) => tracing::error!(
            error = %error,
            "joining the relay job failed; `wsmp trust full` and other local changes are refused while this relay runs"
        ),
    }
}
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const USER_SERVICE: &str =
    "it runs in a service of your systemd user manager; run it from a terminal or an SSH session";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const UNTRACED: &str = "its parent processes do not lead back to a terminal or an SSH session";

/// Whether `pid` was started by wsmp (a command, job, runtime or terminal),
/// as far as this machine can tell: `Err` names why it counts as started.
///
/// On Linux it is refused when:
/// - (a) it or a readable ancestor carries `WSMP_JOB`;
/// - (b) it or an ancestor runs in a wsmp cgroup: `wsmp.service`, a `wsmp-*`
///   unit, a `wsmp_i_*` runtime slice, a `systemd-run` transient unit
///   (`run-*.service`, `run-*.scope`), or the relay's own service cgroup;
/// - (c) an ancestor is the relay (`daemon_pid`, or any `wsmp … run`). The
///   relay is a child subreaper (`crate::process::subreaper`), so an orphan of its
///   commands (`setsid -f`, a double fork) re-parents to it, not to init.
///   A daemon a command started (a tmux server, `gpg-agent`) is then the
///   relay's, and so is everything it later starts, while the relay runs;
/// - (d) it runs in a service of the user's systemd manager
///   (`user@UID.service/…/x.service/…`): a person's shell runs in a session
///   or app scope, while `systemd-run --user --unit=x` makes a service.
///
/// The walk goes up the parents to pid 1. An ancestor whose environment
/// cannot be read (non-dumpable, more capabilities, another uid) is passed
/// (environments above it are not read; cgroups and the relay still are)
/// only when it is the user's systemd manager
/// (`user@UID.service/init.scope`) or in a logind session
/// (`session-N.scope`); any other one is refused, so commands from cron,
/// at or a system service (cloud-init) are refused too.
///
/// This stops `env -u WSMP_JOB`, `systemd-run --user`, cron and at, and an
/// orphan of the relay's commands while the relay runs (its service cgroup,
/// or the relay as subreaper when run by hand). It is no boundary against
/// code running as the user, which can still move itself into a cgroup
/// named like a terminal's, ask the person's tmux to run a command, or `ssh`
/// back in; nor against an orphan that outlives a relay run by hand, which
/// re-parents away from it when it exits.
#[cfg(target_os = "linux")]
pub fn started_by_wsmp(pid: i32, daemon_pid: u32) -> Result<(), &'static str> {
    started_by_wsmp_in(std::path::Path::new("/proc"), pid, daemon_pid)
}

/// The systemd cgroup path of a `/proc/<pid>/cgroup` text: the
/// `name=systemd` line (v1 and hybrid, where `0::` may say just `/`), else
/// the unified (`0::`) line, else the first.
#[cfg(target_os = "linux")]
fn systemd_path(cgroup: &str) -> &str {
    let pick = cgroup
        .lines()
        .find(|line| line.contains(":name=systemd:"))
        .or_else(|| cgroup.lines().find(|line| line.starts_with("0::")))
        .or_else(|| cgroup.lines().next())
        .unwrap_or("");
    pick.splitn(3, ':').nth(2).unwrap_or(pick)
}

#[cfg(target_os = "linux")]
fn is_user_manager_unit(unit: &str) -> bool {
    unit.starts_with("user@") && unit.ends_with(".service")
}

#[cfg(target_os = "linux")]
fn units(cgroup: &str) -> Vec<&str> {
    systemd_path(cgroup)
        .split('/')
        .filter(|unit| !unit.is_empty())
        .collect()
}

/// (d): inside a service unit of the user's systemd manager, at any depth
/// (a service may make sub-cgroups of its own).
#[cfg(target_os = "linux")]
fn in_user_service(cgroup: &str) -> bool {
    let units = units(cgroup);
    units
        .iter()
        .position(|unit| is_user_manager_unit(unit))
        .is_some_and(|manager| {
            units[manager + 1..]
                .iter()
                .any(|unit| unit.ends_with(".service"))
        })
}

/// Where a walk may end at an unreadable ancestor: the user's systemd
/// manager itself (`user@UID.service/init.scope`), or a logind session
/// (`session-N.scope`: SSH, a console, `su`), which only a login creates.
/// Anything else (cron, at, other system services, an unreadable cgroup) is
/// a place a job can reach.
#[cfg(target_os = "linux")]
fn unreadable_may_end_walk(cgroup: &str) -> bool {
    let units = units(cgroup);
    match units.iter().position(|unit| is_user_manager_unit(unit)) {
        Some(manager) => units.len() == manager + 2 && units[manager + 1] == "init.scope",
        None => units
            .last()
            .is_some_and(|leaf| leaf.starts_with("session-") && leaf.ends_with(".scope")),
    }
}

#[cfg(target_os = "linux")]
fn cgroup_refused(cgroup: &str, daemon_cgroup: Option<&str>) -> bool {
    cgroup.lines().any(|line| {
        let path = line.splitn(3, ':').nth(2).unwrap_or(line);
        path.split('/').any(|unit| {
            // Seen from inside another cgroup namespace (`unshare -C`).
            unit == ".."
                || unit.starts_with("wsmp-")
                || unit.starts_with("wsmp_i_")
                || unit == "wsmp.service"
                || (unit.starts_with("run-") && unit.ends_with(".service"))
                || (unit.starts_with("run-") && unit.ends_with(".scope"))
        }) || daemon_cgroup.is_some_and(|daemon| daemon == path && path != "/")
    })
}

/// (c): a relay process, `wsmp … run` (its command line is its own, not
/// the job's to forge).
#[cfg(target_os = "linux")]
fn is_relay(cmdline: &[u8]) -> bool {
    let mut args = cmdline.split(|b| *b == 0).filter(|arg| !arg.is_empty());
    let Some(program) = args.next() else {
        return false;
    };
    let name = program.rsplit(|b| *b == b'/').next().unwrap_or(program);
    name == b"wsmp" && args.any(|arg| arg == b"run")
}

#[cfg(target_os = "linux")]
pub(crate) fn started_by_wsmp_in(
    proc_root: &std::path::Path,
    pid: i32,
    daemon_pid: u32,
) -> Result<(), &'static str> {
    const UNKNOWN: &str = "unknown caller";
    let daemon_cgroup = (daemon_pid != 0)
        .then(|| {
            std::fs::read_to_string(proc_root.join(daemon_pid.to_string()).join("cgroup")).ok()
        })
        .flatten()
        .map(|text| systemd_path(&text).to_string())
        // Only a service unit is the daemon's own: a relay started by hand
        // shares the person's session scope with their other terminals.
        .filter(|path| path.ends_with(".service"));
    let mut pid = u32::try_from(pid).map_err(|_| UNKNOWN)?;
    if pid == 0 {
        return Err(UNKNOWN);
    }
    // Read once: the caller's own checks below use this same text.
    let caller_cgroup = std::fs::read_to_string(proc_root.join(pid.to_string()).join("cgroup"))
        .map_err(|_| UNKNOWN)?;
    if cgroup_refused(&caller_cgroup, daemon_cgroup.as_deref()) {
        return Err(STARTED);
    }
    if in_user_service(&caller_cgroup) {
        return Err(USER_SERVICE);
    }
    // Past a login or user-manager boundary, environments are no longer
    // read (they belong to sshd, logind or the manager), but the relay and
    // wsmp's cgroups are still looked for: a helper made non-dumpable under a
    // relay started from SSH does not end the walk before the relay.
    let mut past_boundary = false;
    for depth in 0..256 {
        if pid == daemon_pid {
            return Err(STARTED);
        }
        let dir = proc_root.join(pid.to_string());
        // A process that is gone (or hidden) cannot be judged.
        let parent = parent_pid(&dir).ok_or(UNTRACED)?;
        let cgroup = if depth == 0 {
            caller_cgroup.clone()
        } else {
            std::fs::read_to_string(dir.join("cgroup")).map_err(|_| UNTRACED)?
        };
        if cgroup_refused(&cgroup, daemon_cgroup.as_deref()) {
            return Err(STARTED);
        }
        if depth > 0 && std::fs::read(dir.join("cmdline")).is_ok_and(|line| is_relay(&line)) {
            return Err(STARTED);
        }
        if !past_boundary {
            match std::fs::read(dir.join("environ")) {
                Ok(environ) => {
                    if environ
                        .split(|b| *b == 0)
                        .any(|entry| entry.starts_with(format!("{JOB_MARKER_ENV}=").as_bytes()))
                    {
                        return Err(STARTED);
                    }
                }
                // The caller itself must be readable; an unreadable ancestor
                // is passed only where a job cannot put one.
                Err(_) if depth > 0 && unreadable_may_end_walk(&cgroup) => past_boundary = true,
                Err(_) => return Err(UNTRACED),
            }
        }
        if parent <= 1 {
            return Ok(());
        }
        pid = parent;
    }
    Err(UNTRACED)
}

#[cfg(target_os = "linux")]
fn parent_pid(dir: &std::path::Path) -> Option<u32> {
    let stat = std::fs::read_to_string(dir.join("stat")).ok()?;
    // `pid (comm) state ppid ...`; comm may contain spaces or parentheses.
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

/// macOS: no `/proc`; refuse descendants of the daemon (`ps -o ppid=`).
/// The requesting process checked its own `WSMP_JOB` marker.
#[cfg(all(unix, not(target_os = "linux")))]
pub fn started_by_wsmp(pid: i32, daemon_pid: u32) -> Result<(), &'static str> {
    let mut pid = u32::try_from(pid).map_err(|_| "unknown caller")?;
    for _ in 0..256 {
        if pid == daemon_pid {
            return Err(STARTED);
        }
        if pid <= 1 {
            return Ok(());
        }
        let output = std::process::Command::new("ps")
            .args(["-o", "ppid=", "-p", &pid.to_string()])
            .output()
            .map_err(|_| STARTED)?;
        pid = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .map_err(|_| STARTED)?;
    }
    Err(STARTED)
}

/// Windows: refuse the relay itself, every member of the relay's job
/// ([`join_relay_job`]), which holds everything the relay started and what
/// those started, whether or not they kept `WSMP_JOB`, and every member of a
/// runtime host's job, which an earlier relay may have started
/// ([`wsmp_windows::in_host_job`]). A process that cannot be judged is
/// refused, and so is every caller when the relay has no job.
///
/// Not covered, unlike Linux: a member can have a process outside the job
/// start something for it (Task Scheduler, WMI, Explorer). Terminals are
/// therefore Full control only on Windows, where this check guards nothing
/// the server could not already do.
#[cfg(windows)]
pub fn started_by_wsmp(pid: i32, daemon_pid: u32) -> Result<(), &'static str> {
    let pid = u32::try_from(pid).map_err(|_| "unknown caller")?;
    if pid == 0 || pid == daemon_pid {
        return Err(STARTED);
    }
    let job = RELAY_JOB.get().ok_or(NO_RELAY_JOB)?;
    match job.contains(pid) {
        Ok(false) => {}
        Ok(true) => return Err(STARTED),
        Err(_) => return Err("unknown caller"),
    }
    match wsmp_windows::in_host_job(pid) {
        Ok(false) => Ok(()),
        Ok(true) => Err(STARTED),
        Err(_) => Err("unknown caller"),
    }
}

/// The daemon's trust: one atomic word holding both whether the node is at
/// Full control and how many lowerings there were (`(lowerings << 1) | full`),
/// so every reader sees the two together. The one source of truth for trust:
/// the file relay, sessions and update workers read it here at the moment of
/// each step instead of keeping a copy of their own.
pub struct TrustAuthority {
    state: std::sync::atomic::AtomicU64,
}

/// One consistent reading of [`TrustAuthority`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrustSnapshot {
    /// Lowerings so far (every lowering counts, whether it changed trust or not).
    pub lowerings: u64,
    pub full: bool,
}

impl TrustSnapshot {
    fn decode(state: u64) -> Self {
        Self {
            lowerings: state >> 1,
            full: state & 1 == 1,
        }
    }
}

impl TrustAuthority {
    pub fn new(full: bool) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            state: std::sync::atomic::AtomicU64::new(u64::from(full)),
        })
    }

    pub fn snapshot(&self) -> TrustSnapshot {
        TrustSnapshot::decode(self.state.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// Full control right now.
    pub fn full_control(&self) -> bool {
        self.snapshot().full
    }

    /// Relay only and one more lowering, in one atomic step. Returns whether
    /// the node was at Full control.
    pub fn lower(&self) -> bool {
        use std::sync::atomic::Ordering;
        // A CAS loop rather than `fetch_update`, which current Rust deprecates for a
        // replacement newer than our MSRV (1.89).
        let mut previous = self.state.load(Ordering::SeqCst);
        loop {
            let next = (previous >> 1).saturating_add(1) << 1;
            match self.state.compare_exchange_weak(
                previous,
                next,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(current) => previous = current,
            }
        }
        TrustSnapshot::decode(previous).full
    }

    /// Full control (the lowering count stays). Returns whether it changed.
    pub fn raise(&self) -> bool {
        let previous = self.state.fetch_or(1, std::sync::atomic::Ordering::SeqCst);
        !TrustSnapshot::decode(previous).full
    }
}

/// Full control as one piece of work started under it ([`TrustWatch::new`],
/// which `TerminalStartup::trust_watch` hands out): it holds while the daemon
/// is at Full control and has not been lowered since the watch was taken. Read on any
/// thread, at the moment of each step; no poll in between.
#[derive(Clone)]
pub struct TrustWatch {
    authority: std::sync::Arc<TrustAuthority>,
    lowerings: u64,
}

impl TrustWatch {
    /// A watch on `authority` from now: revoked from the next lowering on.
    pub fn new(authority: &std::sync::Arc<TrustAuthority>) -> Self {
        Self {
            lowerings: authority.snapshot().lowerings,
            authority: std::sync::Arc::clone(authority),
        }
    }

    /// The node was lowered since this watch was taken (even if it was
    /// raised again since), or it is not at Full control now.
    pub fn revoked(&self) -> bool {
        self.authority.snapshot()
            != TrustSnapshot {
                lowerings: self.lowerings,
                full: true,
            }
    }

    /// Test-only: a watch on a daemon at Full control that nothing lowers.
    #[cfg(test)]
    pub fn full_for_tests() -> Self {
        Self {
            authority: TrustAuthority::new(true),
            lowerings: 0,
        }
    }
}

#[cfg(test)]
mod authority_tests {
    use super::*;

    /// Trust and the lowering count are one value: every reading sees both
    /// as one change left them, and every lowering counts.
    #[test]
    fn the_trust_snapshot_reads_trust_and_lowerings_together() {
        let authority = TrustAuthority::new(false);
        assert_eq!(
            authority.snapshot(),
            TrustSnapshot {
                lowerings: 0,
                full: false
            }
        );
        assert!(authority.raise());
        assert!(!authority.raise());
        assert!(authority.lower());
        assert!(!authority.lower(), "already Relay only");
        assert_eq!(
            authority.snapshot(),
            TrustSnapshot {
                lowerings: 2,
                full: false
            }
        );
        assert!(authority.raise());
        assert_eq!(
            authority.snapshot(),
            TrustSnapshot {
                lowerings: 2,
                full: true
            }
        );
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    const RELAY_JOB_HELPER: &str = "WSMP_TEST_RELAY_JOB_HELPER";

    /// Joining a job changes this whole process (and what every other test
    /// in it starts), so the check runs in a child test process.
    #[test]
    fn the_relay_job_refuses_what_the_relay_started() {
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "node::trust::windows_tests::relay_job_helper",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(RELAY_JOB_HELPER, "1")
            .env_remove(JOB_MARKER_ENV)
            .output()
            .expect("helper");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{stdout}{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            stdout.contains("RELAY_JOB_OK"),
            "the helper did not run: {stdout}"
        );
    }

    /// The relay-like process of the test above. Does nothing unless spawned
    /// by it.
    #[test]
    fn relay_job_helper() {
        if std::env::var_os(RELAY_JOB_HELPER).is_none() {
            return;
        }
        let spawn = || {
            std::process::Command::new("cmd")
                .args(["/C", "ping -n 30 127.0.0.1 >nul"])
                .stdout(std::process::Stdio::null())
                .spawn()
                .expect("spawn")
        };
        // Started before the relay joined its job: a person's own process.
        let mut outside = spawn();
        join_relay_job();
        assert!(RELAY_JOB.get().is_some(), "joined");
        // Through the same job tree as a command (its own kill-on-close job,
        // nested in the relay's), with the marker removed.
        let mut command = std::process::Command::new("cmd");
        command
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .env_remove(JOB_MARKER_ENV);
        let inside = crate::process::job_tree::spawn(command).expect("job spawn");
        let as_pid = |pid: u32| i32::try_from(pid).expect("pid");
        let me = std::process::id();
        assert_eq!(started_by_wsmp(as_pid(outside.id()), me), Ok(()));
        assert_eq!(started_by_wsmp(as_pid(inside.id()), me), Err(STARTED));
        assert_eq!(started_by_wsmp(as_pid(me), me), Err(STARTED));
        assert!(started_by_wsmp(0, me).is_err());
        drop(inside);
        let _ = outside.kill();
        let _ = outside.wait();
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        writeln!(out, "RELAY_JOB_OK").expect("stdout");
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::path::Path;

    fn process(root: &Path, pid: u32, ppid: u32, environ: &[&str], cgroup: &str) {
        let dir = root.join(pid.to_string());
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(
            dir.join("stat"),
            format!("{pid} (sh (x)) S {ppid} 1 1 0 -1"),
        )
        .expect("stat");
        let mut env = Vec::new();
        for entry in environ {
            env.extend_from_slice(entry.as_bytes());
            env.push(0);
        }
        std::fs::write(dir.join("environ"), env).expect("environ");
        std::fs::write(dir.join("cgroup"), cgroup).expect("cgroup");
        std::fs::write(dir.join("cmdline"), b"sh\0").expect("cmdline");
    }

    /// A process whose environment cannot be read (non-dumpable, more
    /// capabilities, or another uid).
    fn unreadable(root: &Path, pid: u32, ppid: u32, cgroup: &str) {
        process(root, pid, ppid, &[], cgroup);
        std::fs::remove_file(root.join(pid.to_string()).join("environ")).expect("environ");
    }

    const MANAGER: &str = "0::/user.slice/user-1000.slice/user@1000.service/init.scope\n";
    const APP: &str = "0::/user.slice/user-1000.slice/user@1000.service/app.slice";

    #[test]
    fn a_person_s_shell_passes_its_unreadable_session_ancestors() {
        let root = tempfile::tempdir().expect("proc");
        // Desktop: a tmux shell under the user's systemd manager.
        let tmux = format!("{APP}/app-org.gnome.Terminal.slice/tmux-spawn-1.scope\n");
        process(root.path(), 50, 40, &["HOME=/h"], &tmux);
        process(root.path(), 40, 30, &["HOME=/h"], &tmux);
        unreadable(root.path(), 30, 1, MANAGER);
        assert_eq!(started_by_wsmp_in(root.path(), 50, 0), Ok(()));
        // SSH: the post-auth sshd (non-dumpable) in a logind session.
        let session = "0::/user.slice/user-1000.slice/session-3.scope\n";
        process(root.path(), 60, 59, &["HOME=/h"], session);
        unreadable(root.path(), 59, 58, session);
        unreadable(root.path(), 58, 1, "0::/system.slice/ssh.service\n");
        assert_eq!(started_by_wsmp_in(root.path(), 60, 0), Ok(()));
        // A relay started from SSH, and a helper of its command made
        // non-dumpable: the walk goes on past the helper to the relay.
        process(root.path(), 90, 89, &["HOME=/h"], session);
        unreadable(root.path(), 89, 88, session);
        process(root.path(), 88, 59, &["HOME=/h"], session);
        std::fs::write(root.path().join("88").join("cmdline"), b"wsmp\0run\0").expect("cmdline");
        assert!(started_by_wsmp_in(root.path(), 90, 0).is_err());
        // An ancestor that went away between reads is not a boundary.
        process(root.path(), 95, 94, &["HOME=/h"], session);
        process(root.path(), 94, 1, &[], session);
        std::fs::remove_file(root.path().join("94").join("cgroup")).expect("cgroup");
        assert!(started_by_wsmp_in(root.path(), 95, 0).is_err());
        // cron or at: the job's crontab runs under the unreadable cron
        // daemon, outside any session.
        let cron = "0::/system.slice/cron.service\n";
        process(root.path(), 70, 69, &["HOME=/h"], cron);
        unreadable(root.path(), 69, 68, cron);
        unreadable(root.path(), 68, 1, cron);
        assert!(started_by_wsmp_in(root.path(), 70, 0).is_err());
        // An unreadable ancestor whose cgroup cannot be read either.
        process(root.path(), 80, 79, &["HOME=/h"], session);
        unreadable(root.path(), 79, 1, "");
        assert!(started_by_wsmp_in(root.path(), 80, 0).is_err());
    }

    #[test]
    fn user_manager_services_and_runtime_slices_count_as_wsmp_s() {
        let root = tempfile::tempdir().expect("proc");
        // `systemd-run --user --unit=x env -u WSMP_JOB …`: parent is the
        // manager, but the caller runs in a user service.
        process(
            root.path(),
            50,
            30,
            &["HOME=/h"],
            &format!("{APP}/x.service\n"),
        );
        unreadable(root.path(), 30, 1, MANAGER);
        assert!(started_by_wsmp_in(root.path(), 50, 0).is_err());
        // A runtime rank's scope in its `wsmp_i_*` slice, whatever the scope's name.
        process(
            root.path(),
            60,
            30,
            &[],
            &format!("{APP}/wsmp_i_abcdefabcdef_r0.slice/app-x.scope\n"),
        );
        assert!(started_by_wsmp_in(root.path(), 60, 0).is_err());
        // A sub-cgroup the service made of its own.
        process(root.path(), 65, 30, &[], &format!("{APP}/x.service/sub\n"));
        assert!(started_by_wsmp_in(root.path(), 65, 0).is_err());
        // Hybrid hierarchy: the unified line says `/`, systemd's says where.
        process(
            root.path(),
            66,
            30,
            &[],
            &format!("0::/\n1:name=systemd:{}/x.service\n", &APP[3..]),
        );
        assert!(started_by_wsmp_in(root.path(), 66, 0).is_err());
        // Inside another cgroup namespace (`unshare -C`), ancestors read `/..`.
        process(root.path(), 67, 68, &[], "0::/\n");
        process(root.path(), 68, 30, &[], "0::/../../app-x.scope\n");
        assert!(started_by_wsmp_in(root.path(), 67, 0).is_err());
        // An unreadable ancestor inside the manager that is not the manager.
        let scope = format!("{APP}/app-x.scope\n");
        process(root.path(), 70, 69, &[], &scope);
        unreadable(root.path(), 69, 30, &scope);
        assert!(started_by_wsmp_in(root.path(), 70, 0).is_err());
        // The caller itself unreadable.
        unreadable(root.path(), 80, 1, "0::/user.slice/session-1.scope\n");
        assert!(started_by_wsmp_in(root.path(), 80, 0).is_err());
    }

    #[test]
    fn a_relay_ancestor_counts_without_its_pid() {
        let root = tempfile::tempdir().expect("proc");
        let tmux = format!("{APP}/tmux-spawn-1.scope\n");
        // A command of a relay run by hand, after `env -u WSMP_JOB`.
        process(root.path(), 50, 40, &["HOME=/h"], &tmux);
        process(root.path(), 40, 30, &["HOME=/h"], &tmux);
        std::fs::write(
            root.path().join("40").join("cmdline"),
            b"/home/me/.local/bin/wsmp\0-v\0run\0",
        )
        .expect("cmdline");
        unreadable(root.path(), 30, 1, MANAGER);
        assert!(started_by_wsmp_in(root.path(), 50, 0).is_err());
        assert!(is_relay(b"wsmp\0run\0"));
        assert!(!is_relay(b"wsmp\0trust\0full\0"));
        assert!(!is_relay(b"/usr/bin/cargo\0run\0"));
    }

    const SUBREAPER_HELPER: &str = "WSMP_TEST_SUBREAPER_HELPER";

    /// `sh` backgrounds a `sleep` and exits, orphaning it: a double fork.
    /// Returns the orphan's pid.
    fn orphan_a_sleeper() -> u32 {
        use std::io::Read;
        // Through the subreaper registry, as the relay spawns: its scan must
        // not take `sh`'s status.
        let mut sh = crate::process::subreaper::spawn(
            || {
                std::process::Command::new("sh")
                    .args(["-c", "sleep 60 </dev/null >/dev/null 2>&1 & echo $!"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::piped())
                    .spawn()
            },
            |child| Some(child.id()),
        )
        .expect("sh");
        let mut out = String::new();
        sh.stdout
            .take()
            .expect("stdout")
            .read_to_string(&mut out)
            .expect("read");
        assert!(sh.wait().expect("sh status").success());
        out.trim().parse().expect("orphan pid")
    }

    fn wait_until(mut done: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if done() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    /// A line for the test that spawned this helper (the pipe it reads).
    fn say(line: &str) {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        writeln!(out, "{line}").expect("stdout");
        out.flush().expect("stdout");
    }

    /// The relay-like process of the test below (its own process, so this
    /// test binary never becomes a subreaper). Does nothing unless spawned
    /// by that test.
    #[test]
    fn subreaper_helper() {
        if std::env::var_os(SUBREAPER_HELPER).is_none() {
            return;
        }
        let proc_root = Path::new("/proc");
        let me = std::process::id();
        // Before: the orphan goes to init or the user's systemd manager.
        let before = orphan_a_sleeper();
        assert!(wait_until(|| parent_pid(
            &proc_root.join(before.to_string())
        )
        .is_some_and(|parent| parent != me)));
        say(&format!("BEFORE={before}"));
        // As the relay does at startup.
        crate::process::subreaper::start();
        let adopted = orphan_a_sleeper();
        say(&format!("ADOPTED={adopted}"));
        // Hold until the test has judged the orphan (it closes stdin).
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
        for pid in [before, adopted] {
            let _ = nix::sys::signal::kill(
                nix::unistd::Pid::from_raw(i32::try_from(pid).expect("pid")),
                nix::sys::signal::Signal::SIGKILL,
            );
        }
        // The reaper thread reaps the adopted orphan: it does not stay a zombie.
        assert!(
            wait_until(|| !proc_root.join(adopted.to_string()).exists()),
            "the adopted orphan was not reaped"
        );
        say("REAPED");
    }

    #[test]
    fn a_double_forked_orphan_of_a_subreaper_relay_is_refused() {
        use std::io::{BufRead, BufReader};
        let mut helper = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "node::trust::tests::subreaper_helper",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(SUBREAPER_HELPER, "1")
            .env_remove(JOB_MARKER_ENV)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("helper");
        let helper_pid = helper.id();
        let mut lines = BufReader::new(helper.stdout.take().expect("stdout")).lines();
        let mut value = |key: &str| -> u32 {
            lines
                .by_ref()
                .map_while(Result::ok)
                // libtest prints the test's name first, on the same line.
                .find_map(|line| line.rsplit_once(key)?.1.trim().parse().ok())
                .unwrap_or_else(|| panic!("helper printed no {key}"))
        };
        let before = value("BEFORE=");
        let adopted = value("ADOPTED=");
        let proc_root = Path::new("/proc");
        assert_ne!(
            parent_pid(&proc_root.join(before.to_string())),
            Some(helper_pid),
            "without the subreaper, the orphan leaves the relay"
        );
        assert_eq!(
            parent_pid(&proc_root.join(adopted.to_string())),
            Some(helper_pid),
            "the subreaper adopts the double-forked orphan"
        );
        let adopted_pid = i32::try_from(adopted).expect("pid");
        assert!(started_by_wsmp(adopted_pid, helper_pid).is_err());
        // Rule (c) itself: with a cgroup check that never fires, the walk
        // still stops at the relay (the helper) above the orphan. (Run under
        // a user service or a `run-*` scope, rules (b) and (d) fire first.)
        let me = i32::try_from(std::process::id()).expect("pid");
        if started_by_wsmp(me, 0).is_ok() {
            assert_eq!(started_by_wsmp(adopted_pid, helper_pid), Err(STARTED));
            assert_eq!(
                started_by_wsmp(adopted_pid, 0),
                Ok(()),
                "without the relay's pid"
            );
        }
        drop(helper.stdin.take());
        assert!(
            // Read to the end: a closed pipe would fail the helper's last prints.
            lines
                .map_while(Result::ok)
                .filter(|line| line.ends_with("REAPED"))
                .count()
                == 1,
            "the helper did not reap its orphan"
        );
        assert!(helper.wait().expect("helper exit").success());
    }

    #[test]
    fn cgroup_paths_read_from_unified_or_v1_files() {
        assert_eq!(
            systemd_path("12:cpu:/x\n1:name=systemd:/user.slice/a.scope\n"),
            "/user.slice/a.scope"
        );
        assert_eq!(systemd_path("0::/a/b.scope\n"), "/a/b.scope");
        assert!(in_user_service(&format!("{APP}/x.service")));
        assert!(!in_user_service(&format!("{APP}/x.scope")));
        assert!(!in_user_service("0::/system.slice/x.service"));
        assert!(unreadable_may_end_walk(MANAGER));
        assert!(unreadable_may_end_walk(
            "0::/user.slice/user-1000.slice/session-3.scope"
        ));
        assert!(!unreadable_may_end_walk("0::/system.slice/ssh.service"));
        assert!(!unreadable_may_end_walk("0::/system.slice/cron.service"));
        assert!(!unreadable_may_end_walk(""));
        assert!(in_user_service(&format!("{APP}/x.service/sub")));
        assert!(!unreadable_may_end_walk(&format!("{APP}/x.scope")));
    }

    #[test]
    fn a_terminal_outside_the_job_tree_may_raise() {
        let root = tempfile::tempdir().expect("proc");
        process(
            root.path(),
            50,
            40,
            &["HOME=/h"],
            "0::/user.slice/session-1.scope\n",
        );
        process(
            root.path(),
            40,
            1,
            &["HOME=/h"],
            "0::/user.slice/session-1.scope\n",
        );
        assert_eq!(started_by_wsmp_in(root.path(), 50, 999), Ok(()));
    }

    #[test]
    fn job_tree_processes_may_not_raise() {
        let root = tempfile::tempdir().expect("proc");
        // A marked ancestor, even when the peer dropped the marker.
        process(root.path(), 50, 40, &["HOME=/h"], "0::/user.slice\n");
        process(root.path(), 40, 1, &["WSMP_JOB=1"], "0::/user.slice\n");
        assert!(started_by_wsmp_in(root.path(), 50, 999).is_err());
        // A runtime unit's process.
        process(
            root.path(),
            60,
            1,
            &[],
            "0::/user.slice/user@1000.service/app.slice/wsmp-i-abc-r0.service\n",
        );
        assert!(started_by_wsmp_in(root.path(), 60, 999).is_err());
        // The relay's own service (a `setsid` escapee from a command).
        process(
            root.path(),
            61,
            1,
            &[],
            "0::/user.slice/user@1000.service/app.slice/wsmp.service\n",
        );
        assert!(started_by_wsmp_in(root.path(), 61, 999).is_err());
        // A `systemd-run --user --pty` transient unit.
        process(
            root.path(),
            62,
            1,
            &[],
            "0::/user.slice/user@1000.service/app.slice/run-u12.service\n",
        );
        assert!(started_by_wsmp_in(root.path(), 62, 999).is_err());
        // The daemon's own cgroup, whatever it is called.
        process(
            root.path(),
            999,
            1,
            &[],
            "0::/system.slice/custom-relay.service\n",
        );
        process(
            root.path(),
            63,
            1,
            &[],
            "0::/system.slice/custom-relay.service\n",
        );
        assert!(started_by_wsmp_in(root.path(), 63, 999).is_err());
        // A descendant of the daemon.
        process(root.path(), 70, 999, &[], "0::/x\n");
        assert!(started_by_wsmp_in(root.path(), 70, 999).is_err());
        // An unreadable process is refused.
        assert!(started_by_wsmp_in(root.path(), 80, 999).is_err());
        assert!(started_by_wsmp_in(root.path(), 0, 999).is_err());
    }
}
