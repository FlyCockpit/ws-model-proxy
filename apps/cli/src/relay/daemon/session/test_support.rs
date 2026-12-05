//! A session with empty stores and no process runner, for dispatch and egress tests.

use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};

use crate::node::config::Config;
use crate::node::runtime_store::Defines;
use crate::relay::sessions::{DEFAULT_COMMAND_MAX, ExecRegistry, TerminalRegistry};
use crate::relay::startup::TerminalStartup;
use crate::relay::update::agent::DaemonUpdate;
use crate::services::relay_bus::FromWorker;

use super::super::node_runtimes::NodeRuntimes;
use super::super::requests::RelayRequests;
use super::access::SessionAccess;
use super::{Session, SessionPhase};

pub(in crate::relay::daemon) fn with_session<T>(
    run: impl FnOnce(&Config, &TerminalStartup, &mut Session<'_>, &Receiver<FromWorker>) -> T,
) -> T {
    let config = Config::default();
    let startup = TerminalStartup::from_key_with_home(
        crate::wire::terminal_crypto::CliTerminalKey::generate().expect("key"),
        &config,
        None,
    );
    let root = tempfile::tempdir().expect("file root");
    let policy =
        crate::services::file_ops::Policy::from_environment(vec![root.path().into()], false);
    let runtime = Arc::new(crate::services::file_relay::FileRuntime::new(
        crate::services::file_ops::FileOps::new(
            policy,
            crate::services::file_ops::EtagKey::random(),
        ),
    ));
    let (worker_tx, worker_rx) = mpsc::sync_channel(64);
    let mut execs = ExecRegistry::new(worker_tx.clone(), DEFAULT_COMMAND_MAX);
    let mut update = DaemonUpdate::disconnected_for_test();
    let mut deferred = Vec::new();
    let mut lowerings = startup.trust_snapshot().lowerings;
    let mut session = Session {
        worker_tx: worker_tx.clone(),
        requests: RelayRequests::new(),
        terminals: TerminalRegistry::new(worker_tx.clone()),
        execs: &mut execs,
        deferred: &mut deferred,
        held: Vec::new(),
        lowerings_applied: &mut lowerings,
        stt: crate::services::stt::SttRegistry::new(worker_tx),
        files: crate::services::file_relay::FileRelay::new(
            runtime,
            startup.trust_authority(),
            Arc::new(|_, _| {}),
        ),
        phase: SessionPhase::AwaitingHelloOk,
        access: SessionAccess::default(),
        telemetry: None,
        defines: Defines::default(),
        runtimes: NodeRuntimes::default(),
        runner: None,
        inventories: Arc::new(
            crate::services::runtimes::inventory::Inventories::start().expect("inventory worker"),
        ),
        observed_generation: 0,
        metric_commands_applied: None,
        update: &mut update,
        update_idle_checked: None,
    };
    run(&config, &startup, &mut session, &worker_rx)
}
