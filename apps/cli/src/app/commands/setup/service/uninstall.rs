//! Uninstall under the update lock, with a final stop after removing persistence.
use crate::relay::update::deadman::Scheduler;
use crate::relay::update::state::{self, Lifecycle, UpdateLock};
use anyhow::{Context, Result};
use std::path::Path;
use std::time::Duration;

const LOCK_WAIT: Duration = Duration::from_secs(3);

trait Manager {
    fn stop_unload(&mut self) -> Result<bool>;
    fn remove_files(&mut self) -> Result<bool>;
    fn finish_removal(&mut self) -> Result<bool>;
}

fn uninstall(
    manager: &mut dyn Manager,
    scheduler: &dyn Scheduler,
    job: &str,
    update_dir: &Path,
    lock_wait: Duration,
) -> Result<bool> {
    // A sleeping macOS dead-man is "running" throughout the trial. Only the
    // update lock proves that no install or file restore is in progress:
    // flow/rollback.rs holds it across restore_durably and the state save.
    let _lock = UpdateLock::wait(update_dir, lock_wait)
        .context("lock the update state before uninstalling; nothing changed")?
        .context("an update or its rollback is in progress; try again when it has finished")?;
    let mut update =
        state::load(update_dir).context("read the update state before uninstalling")?;
    anyhow::ensure!(
        !update
            .as_ref()
            .is_some_and(|current| current.lifecycle == Lifecycle::RollingBack),
        "an update rollback is unfinished; try again when it has finished"
    );
    let stopped = manager
        .stop_unload()
        .context("stop and unload the relay service before removing anything")?;
    if let Some(current) = update.as_mut() {
        match current.lifecycle {
            Lifecycle::Armed | Lifecycle::Swapped => {
                // Persist the existing terminal lifecycle before ending the job. A child
                // can outlive its console host (including a 1.0.0 recovery binary), but
                // reads Failed as settled and neither restores files nor restarts.
                // If a later uninstall step fails, the trial intentionally stays settled.
                current.fail(
                    crate::wire::protocol::frames::UpdateReason::Internal,
                    "the service was uninstalled",
                )?;
                state::save(update_dir, current)
                    .context("settle the update before removing its dead-man")?;
            }
            Lifecycle::RolledBack {
                restart_pending: true,
                ..
            } => {
                // A rolled-back update whose restart was still owed is settled now so
                // recovery files are no longer held back after the dead-man is removed.
                current.restart_done();
                state::save(update_dir, current)
                    .context("settle the rolled-back update before removing its dead-man")?;
            }
            _ => {}
        }
    }
    let pending = scheduler
        .present()
        .with_context(|| format!("checking update dead-man `{job}`"))?;
    if pending {
        scheduler.remove_for_uninstall().with_context(|| {
            format!("disarm update dead-man `{job}` before removing the service files")
        })?;
    }
    anyhow::ensure!(
        !scheduler
            .present()
            .with_context(|| format!("verifying update dead-man `{job}` was removed"))?,
        "update dead-man `{job}` is still present; disarm it before removing the service files"
    );
    if let Some(current) = update.as_ref() {
        crate::relay::update::flow::sweep_recovery(update_dir, &current.live_path, Some(scheduler));
    }
    // Catch a dead-man that restarted after releasing its update lock.
    // A pre-removal stop alone cannot fence an updater already about to
    // restart: finish_removal stops once more after persistence is gone.
    let stopped_again = manager
        .stop_unload()
        .context("stop and unload the relay service again after removing the update dead-man")?;
    let removed = manager
        .remove_files()
        .context("remove the stopped service's files")?;
    let stopped_finally = manager.finish_removal().context(
        "service files removed; finish reloading and stopping the relay before installing again",
    )?;
    Ok(stopped || pending || stopped_again || removed || stopped_finally)
}

struct SystemManager {
    #[cfg(windows)]
    processes: crate::host::service::task_scheduler::RelayProcesses,
}

impl Manager for SystemManager {
    fn stop_unload(&mut self) -> Result<bool> {
        #[cfg(target_os = "linux")]
        {
            crate::host::service::systemd::stop_disable(
                &mut crate::host::service::systemd::UserSystemctl,
                crate::host::service::LINUX_UNIT,
                crate::host::service::service_file()?.exists(),
            )
        }
        #[cfg(target_os = "macos")]
        {
            crate::host::service::launchd::domain::unload_jobs(
                &mut crate::host::service::launchd::SystemLaunchctl,
                &nix::unistd::Uid::effective().as_raw().to_string(),
                crate::host::service::MACOS_LABEL,
                std::time::Instant::now() + crate::host::service::FINITE_COMMAND_TIMEOUT,
            )
        }
        #[cfg(windows)]
        {
            let (names, account) = crate::host::service::task_scheduler::relay_task_names()?;
            let done = crate::host::service::task_names::unregister(
                &crate::host::service::task_scheduler::SystemTasks,
                &names,
                &account,
                || self.processes.verify(),
            )?;
            crate::host::service::task_scheduler::confirm_relay_stopped()?;
            for note in done.notes() {
                crate::app::output::diagnostic(note)?;
            }
            Ok(!done.removed.is_empty())
        }
    }
    fn remove_files(&mut self) -> Result<bool> {
        let file = crate::host::service::service_file()?;
        let removed = remove_file(&file)?;
        #[cfg(target_os = "macos")]
        let removed = remove_file(&crate::host::service::macos_wrapper_path()?)? || removed;
        Ok(removed)
    }

    fn finish_removal(&mut self) -> Result<bool> {
        #[cfg(target_os = "linux")]
        {
            crate::host::service::systemd::finish_uninstall(
                &mut crate::host::service::systemd::UserSystemctl,
                crate::host::service::LINUX_UNIT,
            )
        }
        #[cfg(target_os = "macos")]
        {
            self.stop_unload()
        }
        #[cfg(windows)]
        {
            // The registrations were deleted by stop_unload. A late restart
            // may still have left a relay; stop it through the pinned pipe.
            crate::host::service::task_scheduler::stop_unregistered_relay()?;
            self.processes.verify()?;
            Ok(false)
        }
    }
}

fn remove_file(path: &std::path::Path) -> Result<bool> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("removing `{}`", path.display())),
    }
}

pub(super) fn run() -> Result<()> {
    // Every update/control/wrapper path below must refer to the installed
    // relay, even when the invoking shell has a different state directory.
    if let Some(dir) = crate::host::service::state_dir::override_dir(
        &crate::paths::state_dir()?,
        crate::host::service::state_dir::installed()?,
    ) {
        crate::paths::pin(None, Some(dir))?;
    }
    #[cfg(target_os = "linux")]
    let (scheduler, job): (&dyn Scheduler, &str) = (
        &crate::relay::update::deadman::SystemdTimer,
        "wsmp-update-deadman.timer / wsmp-update-deadman.service",
    );
    #[cfg(target_os = "macos")]
    let (scheduler, job): (&dyn Scheduler, &str) = (
        &crate::relay::update::deadman::LaunchAgent,
        crate::relay::update::deadman::MACOS_LABEL,
    );
    #[cfg(windows)]
    let (scheduler, job): (&dyn Scheduler, &str) = (
        &crate::relay::update::deadman::ScheduledTask,
        crate::relay::update::deadman::WINDOWS_TASK_PREFIX,
    );
    let mut manager = SystemManager {
        #[cfg(windows)]
        processes: crate::host::service::task_scheduler::RelayProcesses::new()?,
    };
    let changed = uninstall(
        &mut manager,
        scheduler,
        job,
        &crate::relay::update::update_dir()?,
        LOCK_WAIT,
    )?;
    crate::app::output::line(if changed {
        "uninstalled relay service"
    } else {
        "no relay service was installed; nothing removed"
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::update::deadman::DeadmanSpec;
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    struct Fake<'a> {
        log: Rc<RefCell<Vec<&'static str>>>,
        relay_running: Rc<Cell<bool>>,
        update_dir: &'a Path,
        fail: &'static str,
        absent: bool,
    }
    impl Fake<'_> {
        fn step(&self, step: &'static str) -> Result<()> {
            assert!(
                self.update_dir.is_dir(),
                "uninstall must create the lock directory"
            );
            {
                assert!(
                    UpdateLock::acquire(self.update_dir)
                        .expect("check lock")
                        .is_none(),
                    "the update lock must stay held during {step}"
                );
            }
            self.log.borrow_mut().push(step);
            anyhow::ensure!(self.fail != step, "{step} refused");
            Ok(())
        }
    }
    impl Manager for Fake<'_> {
        fn stop_unload(&mut self) -> Result<bool> {
            let again = self.log.borrow().contains(&"stop/unload");
            self.step(if again {
                "stop/unload again"
            } else {
                "stop/unload"
            })?;
            Ok(self.relay_running.replace(false))
        }
        fn remove_files(&mut self) -> Result<bool> {
            self.step("files")?;
            assert!(
                !self.relay_running.get(),
                "second stop must catch earlier restarts"
            );
            if self.fail == "late restart" {
                // The updater released its lock before uninstall acquired it,
                // then resumed its restart after the second stop.
                self.relay_running.set(true);
            }
            Ok(!self.absent)
        }
        fn finish_removal(&mut self) -> Result<bool> {
            self.step("reload")?;
            self.step("final stop")?;
            let stopped = self.relay_running.replace(false);
            self.step("confirm final stop")?;
            self.step("reset-failed")?;
            Ok(stopped)
        }
    }
    impl Scheduler for Fake<'_> {
        fn running(&self) -> Result<bool> {
            panic!("a sleeping dead-man's scheduler state cannot guard uninstall")
        }
        fn present(&self) -> Result<bool> {
            let removed = self.log.borrow().contains(&"disarm");
            let checked = self.log.borrow().contains(&"present");
            self.step(if checked { "verify" } else { "present" })?;
            Ok(!self.absent && (!removed || self.fail == "still present"))
        }
        fn remove(&self) -> Result<()> {
            panic!("uninstall must use removal that can end a running instance")
        }
        fn remove_for_uninstall(&self) -> Result<()> {
            self.step("disarm")?;
            if self.fail == "restarted" {
                // A rollback released its restore lock, then restarted the relay
                // while uninstall was stopping it and removing the dead-man.
                self.relay_running.set(true);
            }
            Ok(())
        }
        fn register(&self, _: &DeadmanSpec) -> Result<()> {
            panic!("uninstall never arms")
        }
    }
    fn run_at(
        update_dir: &Path,
        fail: &'static str,
        absent: bool,
        wait: Duration,
    ) -> (Result<bool>, Vec<&'static str>) {
        let log = Rc::new(RefCell::new(vec![]));
        let relay_running = Rc::new(Cell::new(!absent));
        let mut manager = Fake {
            log: log.clone(),
            relay_running: relay_running.clone(),
            update_dir,
            fail,
            absent,
        };
        let scheduler = Fake {
            log: log.clone(),
            relay_running,
            update_dir,
            fail,
            absent,
        };
        let result = uninstall(&mut manager, &scheduler, "test-deadman", update_dir, wait);
        if result.is_ok() {
            assert!(
                !manager.relay_running.get(),
                "success requires a stopped relay"
            );
        }
        let calls = log.borrow().clone();
        (result, calls)
    }
    fn run_fake(fail: &'static str, absent: bool) -> (Result<bool>, Vec<&'static str>) {
        let dir = tempfile::tempdir().expect("dir");
        let result = run_at(dir.path(), fail, absent, Duration::ZERO);
        assert!(
            UpdateLock::acquire(dir.path())
                .expect("released lock")
                .is_some()
        );
        result
    }
    #[test]
    fn sequence_holds_lock_through_removal_reload_final_stop_and_reset() {
        let (result, calls) = run_fake("", false);
        assert!(result.expect("uninstalled sleeping dead-man"));
        assert_eq!(
            calls,
            [
                "stop/unload",
                "present",
                "disarm",
                "verify",
                "stop/unload again",
                "files",
                "reload",
                "final stop",
                "confirm final stop",
                "reset-failed"
            ]
        );
        let (result, calls) = run_fake("", true);
        assert!(!result.expect("already gone at both stops"));
        assert_eq!(
            calls,
            [
                "stop/unload",
                "present",
                "verify",
                "stop/unload again",
                "files",
                "reload",
                "final stop",
                "confirm final stop",
                "reset-failed"
            ]
        );
    }
    #[test]
    fn a_relay_restarted_in_between_is_stopped_again_before_files_go() {
        assert!(
            run_fake("restarted", false)
                .0
                .expect("restarted relay removed")
        );
    }
    #[test]
    fn a_restart_after_the_second_stop_is_stopped_after_files_and_reload() {
        let (result, calls) = run_fake("late restart", false);
        assert!(result.expect("late restart stopped"));
        assert!(calls.ends_with(&[
            "files",
            "reload",
            "final stop",
            "confirm final stop",
            "reset-failed"
        ]));
    }

    #[test]
    fn every_failure_names_the_step_and_prevents_later_steps() {
        for (failure, last, context) in [
            ("stop/unload", "stop/unload", "stop and unload"),
            ("present", "present", "test-deadman"),
            ("disarm", "disarm", "test-deadman"),
            ("verify", "verify", "test-deadman"),
            ("still present", "verify", "test-deadman"),
            (
                "stop/unload again",
                "stop/unload again",
                "again after removing",
            ),
            ("files", "files", "remove the stopped service"),
            ("reload", "reload", "files removed"),
            ("final stop", "final stop", "files removed"),
            ("confirm final stop", "confirm final stop", "files removed"),
            ("reset-failed", "reset-failed", "files removed"),
        ] {
            let (result, calls) = run_fake(failure, false);
            let error = format!("{:#}", result.expect_err(failure));
            assert_eq!(calls.last(), Some(&last), "{failure}");
            assert!(error.contains(context), "{failure}: {error}");
        }
    }
    #[test]
    fn installed_state_directory_selects_the_lock_and_trial_to_settle() {
        let root = tempfile::tempdir().expect("root");
        let caller = root.path().join("caller");
        let installed = root.path().join("installed");
        let update_dir = installed.join("update");
        let current = state::sample(root.path(), state::Phase::Swapped);
        state::save(&update_dir, &current).expect("save");
        let selected = crate::host::service::state_dir::override_dir(&caller, Some(installed))
            .expect("installed path overrides caller");
        let selected_update = selected.join("update");
        let held = UpdateLock::acquire(&selected_update)
            .expect("lock")
            .expect("free");
        let (result, calls) = run_at(&selected_update, "", false, Duration::ZERO);
        assert!(result.is_err());
        assert!(calls.is_empty());
        assert!(!caller.exists());
        drop(held);
        run_at(&selected_update, "", false, Duration::ZERO)
            .0
            .expect("uninstall");
        assert_eq!(
            state::load(&update_dir)
                .expect("load")
                .expect("trial")
                .lifecycle,
            Lifecycle::Failed { reported: false }
        );
        assert!(!caller.exists());
    }

    #[test]
    fn a_busy_update_lock_changes_nothing() {
        let dir = tempfile::tempdir().expect("dir");
        let _held = UpdateLock::acquire(dir.path())
            .expect("lock")
            .expect("free");
        let (result, calls) = run_at(dir.path(), "", false, Duration::ZERO);
        assert_eq!(
            result.expect_err("busy").to_string(),
            "an update or its rollback is in progress; try again when it has finished"
        );
        assert!(calls.is_empty());
    }
    #[test]
    fn a_short_wait_can_acquire_a_released_update_lock() {
        let dir = tempfile::tempdir().expect("dir");
        let held = UpdateLock::acquire(dir.path())
            .expect("lock")
            .expect("free");
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });
        assert!(
            run_at(dir.path(), "", false, Duration::from_secs(2))
                .0
                .expect("waited")
        );
        release.join().expect("release");
    }
    #[test]
    fn a_missing_update_directory_is_locked_and_lock_errors_change_nothing() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("missing/update");
        assert!(!run_at(&path, "", true, Duration::ZERO).0.expect("absent"));
        assert!(path.join("lock").is_file());
        let path = dir.path().join("not-a-directory");
        std::fs::write(&path, "keep").expect("file");
        let (result, calls) = run_at(&path, "", false, Duration::ZERO);
        assert!(format!("{:#}", result.expect_err("lock failed")).contains("nothing changed"));
        assert!(calls.is_empty());
        assert_eq!(std::fs::read_to_string(path).expect("untouched"), "keep");
    }
    #[test]
    fn remove_missing_files_is_fine_and_other_errors_name_the_file() {
        let dir = tempfile::tempdir().expect("dir");
        assert!(!remove_file(&dir.path().join("missing")).expect("missing"));
        assert!(remove_file(dir.path()).is_err());
        let path = dir.path().join("wrapper");
        std::fs::write(&path, "script").expect("write");
        assert!(remove_file(&path).expect("removed"));
    }
    #[test]
    fn interrupted_rollback_or_unreadable_state_refuses_before_any_stop() {
        let dir = tempfile::tempdir().expect("dir");
        let mut current = state::sample(dir.path(), state::Phase::Swapped);
        current.begin_rollback().expect("rollback");
        state::save(dir.path(), &current).expect("save");
        let (result, calls) = run_at(dir.path(), "", false, Duration::ZERO);
        assert_eq!(
            result.expect_err("unfinished").to_string(),
            "an update rollback is unfinished; try again when it has finished"
        );
        assert!(calls.is_empty());
        assert_eq!(state::load(dir.path()).expect("load"), Some(current));
        std::fs::write(state::path(dir.path()), "broken").expect("write");
        let (result, calls) = run_at(dir.path(), "", false, Duration::ZERO);
        assert!(result.is_err());
        assert!(calls.is_empty());
    }

    #[test]
    fn trials_settle_after_the_first_stop_even_if_later_uninstall_fails() {
        for phase in [state::Phase::Armed, state::Phase::Swapped] {
            for failure in ["", "stop/unload", "disarm", "files"] {
                let dir = tempfile::tempdir().expect("dir");
                let current = state::sample(dir.path(), phase);
                state::save(dir.path(), &current).expect("save");
                let (result, _) = run_at(dir.path(), failure, false, Duration::ZERO);
                assert_eq!(result.is_err(), !failure.is_empty());
                let saved = state::load(dir.path()).expect("load").expect("state");
                if failure == "stop/unload" {
                    assert_eq!(saved, current, "failed stop must not settle");
                } else {
                    assert_eq!(saved.lifecycle, Lifecycle::Failed { reported: false });
                    assert_eq!(saved.detail.as_deref(), Some("the service was uninstalled"));
                    assert!(!saved.needs_recovery());
                    // The flat phase read by 1.0.0 is terminal too.
                    let wire = serde_json::to_value(&saved).expect("wire");
                    assert_eq!(wire["phase"], "failed");
                    assert!(wire.get("rollingBack").is_none());
                    assert!(!crate::relay::update::flow::restart_pending(
                        dir.path(),
                        &saved.update_id
                    ));
                    assert_eq!(
                        crate::relay::update::flow::rollback_if_unconfirmed(
                            dir.path(),
                            &saved.update_id,
                            u64::MAX - 1,
                            None,
                            || panic!("settled rollback must not read logs"),
                        )
                        .expect("late child"),
                        crate::relay::update::flow::Rollback::Settled
                    );
                }
            }
        }
    }

    #[test]
    fn settled_updates_are_left_as_they_were() {
        for phase in [
            state::Phase::Confirmed,
            state::Phase::Failed,
            state::Phase::RolledBack,
        ] {
            let dir = tempfile::tempdir().expect("dir");
            let current = state::sample(dir.path(), phase);
            state::save(dir.path(), &current).expect("save");
            run_at(dir.path(), "", false, Duration::ZERO)
                .0
                .expect("uninstall");
            assert_eq!(state::load(dir.path()).expect("load"), Some(current));
        }
    }

    #[test]
    fn later_start_never_rearms_a_settled_trial_and_sweeps_only_the_recovery_copy() {
        use crate::relay::update::{deadman::fake::FakeScheduler, flow, install};
        for phase in [state::Phase::Armed, state::Phase::Swapped] {
            let dir = tempfile::tempdir().expect("dir");
            let update_dir = dir.path().join("update");
            let mut current = state::sample(dir.path(), phase);
            let layout =
                install::Layout::beside(&current.live_path, &current.update_id).expect("layout");
            current.recovery_path = Some(layout.recovery.clone());
            std::fs::write(&current.live_path, "usable live binary").expect("live");
            std::fs::write(&current.prev_path, "old binary").expect("prev");
            install::prepare_recovery(&current.prev_path, &layout.recovery).expect("recovery");
            state::save(&update_dir, &current).expect("save");
            run_at(&update_dir, "", false, Duration::ZERO)
                .0
                .expect("uninstall");
            let scheduler = FakeScheduler::default();
            assert!(matches!(
                flow::on_start(
                    &update_dir,
                    Some(&scheduler),
                    flow::Running {
                        version: &current.to_version,
                        sha256: None
                    },
                    0,
                    0,
                )
                .expect("start"),
                flow::OnStart::Report(_)
            ));
            assert_eq!(*scheduler.registrations.borrow(), 0);
            assert_eq!(
                std::fs::read_to_string(&current.live_path).expect("live"),
                "usable live binary"
            );
            assert!(!layout.recovery.exists(), "settled recovery copy is swept");
            assert!(!flow::restart_pending(&update_dir, &current.update_id));
            assert_eq!(
                flow::no_longer_due(&update_dir, &current.update_id),
                Some(flow::Rollback::Settled)
            );
        }
    }

    #[test]
    fn uninstall_settles_rolled_back_restart_pending_and_sweeps_recovery_copy() {
        use crate::relay::update::install;
        let dir = tempfile::tempdir().expect("dir");
        let update_dir = dir.path().join("update");
        let mut current = state::sample(dir.path(), state::Phase::RolledBack);
        current.lifecycle = Lifecycle::RolledBack {
            restart_pending: true,
            reported: false,
        };
        let layout =
            install::Layout::beside(&current.live_path, &current.update_id).expect("layout");
        current.recovery_path = Some(layout.recovery.clone());
        std::fs::write(&current.live_path, "usable live binary").expect("live");
        std::fs::write(&current.prev_path, "old binary").expect("prev");
        install::prepare_recovery(&current.prev_path, &layout.recovery).expect("recovery");
        state::save(&update_dir, &current).expect("save");
        assert!(layout.recovery.exists());
        run_at(&update_dir, "", false, Duration::ZERO)
            .0
            .expect("uninstall");
        let saved = state::load(&update_dir).expect("load").expect("state");
        assert_eq!(
            saved.lifecycle,
            Lifecycle::RolledBack {
                restart_pending: false,
                reported: false,
            }
        );
        assert!(
            !layout.recovery.exists(),
            "recovery copy must be swept during uninstall"
        );
    }
}
