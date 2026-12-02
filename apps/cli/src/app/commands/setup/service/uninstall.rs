//! Uninstall as a sequence: stop the relay before disarming its rollback job.
use crate::relay::update::deadman::Scheduler;
use anyhow::{Context, Result};

trait Manager {
    fn stop_unload(&mut self) -> Result<bool>;
    fn remove_files(&mut self) -> Result<bool>;
    fn reload(&mut self) -> Result<()>;
}

fn uninstall(manager: &mut dyn Manager, scheduler: &dyn Scheduler, job: &str) -> Result<bool> {
    let running = || -> Result<()> {
        anyhow::ensure!(
            !scheduler
                .running()
                .with_context(|| format!("checking update dead-man `{job}`"))?,
            "an update rollback is running; try again when it finished"
        );
        Ok(())
    };
    running()?;
    let stopped = manager
        .stop_unload()
        .context("stop and unload the relay service before removing anything")?;
    // The stopped relay cannot arm another dead-man. Recheck for a rollback
    // that began while the manager was stopping the relay.
    running()?;
    let pending = scheduler
        .present()
        .with_context(|| format!("checking update dead-man `{job}`"))?;
    if pending {
        scheduler.remove().with_context(|| {
            format!("disarm update dead-man `{job}` before removing the service files")
        })?;
    }
    anyhow::ensure!(
        !scheduler
            .present()
            .with_context(|| format!("verifying update dead-man `{job}` was removed"))?,
        "update dead-man `{job}` is still present; disarm it before removing the service files"
    );
    let removed = manager
        .remove_files()
        .context("remove the stopped service's files")?;
    manager
        .reload()
        .context("service files removed; reload the service manager before installing again")?;
    Ok(stopped || pending || removed)
}

struct SystemManager;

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
            let domain = crate::host::service::launchd::launchd_domain()?;
            crate::host::service::launchd::unload_agent(
                &mut crate::host::service::launchd::SystemLaunchctl,
                &format!("{domain}/{}", crate::host::service::MACOS_LABEL),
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
            )?;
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

    fn reload(&mut self) -> Result<()> {
        #[cfg(target_os = "linux")]
        {
            use crate::host::service::systemd::{UserSystemctl, checked, reset_failed};
            checked(&mut UserSystemctl, &["daemon-reload"])?;
            reset_failed(&mut UserSystemctl, crate::host::service::LINUX_UNIT)?;
        }
        Ok(())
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
    let changed = uninstall(&mut SystemManager, scheduler, job)?;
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
    use std::cell::RefCell;
    use std::rc::Rc;

    struct Fake {
        log: Rc<RefCell<Vec<&'static str>>>,
        fail: &'static str,
        absent: bool,
    }
    impl Fake {
        fn step(&self, step: &'static str) -> Result<()> {
            self.log.borrow_mut().push(step);
            anyhow::ensure!(self.fail != step, "{step} refused");
            Ok(())
        }
    }
    impl Manager for Fake {
        fn stop_unload(&mut self) -> Result<bool> {
            self.step("stop/unload")?;
            Ok(!self.absent)
        }
        fn remove_files(&mut self) -> Result<bool> {
            self.step("files")?;
            Ok(!self.absent)
        }
        fn reload(&mut self) -> Result<()> {
            self.step("reload")
        }
    }
    impl Scheduler for Fake {
        fn running(&self) -> Result<bool> {
            self.step("running")?;
            Ok(self.fail == "rollback"
                || (self.fail == "rollback after stop"
                    && self.log.borrow().contains(&"stop/unload")))
        }
        fn present(&self) -> Result<bool> {
            let removed = self.log.borrow().contains(&"disarm");
            self.step(if removed { "verify" } else { "present" })?;
            Ok(!self.absent && (!removed || self.fail == "still present"))
        }
        fn remove(&self) -> Result<()> {
            self.step("disarm")
        }
        fn register(&self, _: &DeadmanSpec) -> Result<()> {
            panic!("uninstall never arms")
        }
    }
    fn run_fake(fail: &'static str, absent: bool) -> (Result<bool>, Vec<&'static str>) {
        let log = Rc::new(RefCell::new(vec![]));
        let mut manager = Fake {
            log: log.clone(),
            fail,
            absent,
        };
        let scheduler = Fake {
            log: log.clone(),
            fail,
            absent,
        };
        let result = uninstall(&mut manager, &scheduler, "test-deadman");
        let calls = log.borrow().clone();
        (result, calls)
    }
    #[test]
    fn sequence_stops_then_disarms_then_removes_and_reloads() {
        let (result, calls) = run_fake("", false);
        assert!(result.expect("uninstalled"));
        assert_eq!(
            calls,
            [
                "running",
                "stop/unload",
                "running",
                "present",
                "disarm",
                "verify",
                "files",
                "reload"
            ]
        );
        assert!(!run_fake("", true).0.expect("already gone"));
    }
    #[test]
    fn every_failure_names_the_step_and_prevents_later_steps() {
        for (failure, last, context) in [
            ("running", "running", "test-deadman"),
            ("rollback", "running", "try again when it finished"),
            ("stop/unload", "stop/unload", "stop and unload"),
            (
                "rollback after stop",
                "running",
                "try again when it finished",
            ),
            ("present", "present", "test-deadman"),
            ("disarm", "disarm", "test-deadman"),
            ("verify", "verify", "test-deadman"),
            ("still present", "verify", "test-deadman"),
            ("files", "files", "remove the stopped service"),
            ("reload", "reload", "files removed"),
        ] {
            let (result, calls) = run_fake(failure, false);
            let error = format!("{:#}", result.expect_err(failure));
            assert_eq!(calls.last(), Some(&last), "{failure}");
            assert!(error.contains(context), "{failure}: {error}");
        }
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
}
