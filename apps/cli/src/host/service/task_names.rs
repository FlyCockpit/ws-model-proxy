//! Relay and update dead-man scheduled tasks are named by the Windows account SID.
//! The scheduler operations are bounded and the uninstall ordering is covered by fake-scheduler tests.

use anyhow::{Context, Result};

pub const RELAY_PREFIX: &str = "wsmp-relay-";
pub const DEADMAN_PREFIX: &str = "wsmp-update-deadman-";

/// `[A-Za-z0-9._-]` only, so a name is safe in `schtasks` arguments and in
/// a single-quoted PowerShell string.
fn sanitize(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// The 1.0 name: `prefix` and the account SID (`S-1-5-21-…`).
pub fn task_name(prefix: &str, sid: &str) -> String {
    format!("{prefix}{}", sanitize(sid))
}

/// Bounded Task Scheduler operations used to confirm and remove a task.
pub trait Tasks {
    /// Whether a root-folder task of this name is registered. An error when
    /// Task Scheduler cannot say: a failed query must never read as "no task"
    /// (uninstall would report success with the task left behind).
    fn exists(&self, name: &str) -> Result<Presence>;
    /// Its exported XML definition.
    #[cfg(windows)]
    fn definition(&self, name: &str) -> Option<String>;
    /// Capture the original setting before uninstall fences new starts.
    fn enabled(&self, name: &str) -> Result<bool>;
    /// Fence new starts before uninstall ends any owned relay task.
    fn set_enabled(&self, name: &str, enabled: bool) -> Result<()>;
    /// Uninstall requires both the task and its relay to have exited.
    fn end_for_uninstall(&self, name: &str) -> Result<()>;
    /// Recheck scheduler state where still available, and the control pipe.
    fn confirm_stopped_for_uninstall(&self, name: &str) -> Result<()>;
    fn delete(&self, name: &str) -> Result<()>;
}

/// What Task Scheduler says about one task name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Presence {
    Absent,
    Present,
    /// Registered, but this account may not read it: another account's.
    Unreadable,
}

/// Whether this account's own task `name` (a SID name, which no other
/// account registers) is there. Unreadable is an error: it cannot be ours.
pub(crate) fn own_task_exists(tasks: &dyn Tasks, name: &str) -> Result<bool> {
    match tasks.exists(name)? {
        Presence::Absent => Ok(false),
        Presence::Present => Ok(true),
        Presence::Unreadable => {
            anyhow::bail!("the scheduled task `{name}` exists but this account may not read it")
        }
    }
}

/// Whether `schtasks /Query /FO CSV /NH` output lists the root-folder task
/// `name` (names compare without case, as Task Scheduler's do). Each row
/// starts with the quoted task path, `"\<name>",`.
pub fn csv_lists_task(output: &str, name: &str) -> bool {
    let wanted = format!("\"\\{}\",", name.to_lowercase());
    output
        .lines()
        .any(|line| line.trim_start().to_lowercase().starts_with(&wanted))
}

/// A successful delete must be confirmed by a fresh query.
pub(crate) fn delete_verified(tasks: &dyn Tasks, name: &str) -> Result<()> {
    tasks.delete(name)?;
    anyhow::ensure!(
        !own_task_exists(tasks, name)?,
        "scheduled task `{name}` is still registered after deletion"
    );
    Ok(())
}

/// Disable triggers, stop the relay, and confirm deletion before removing service files.
pub fn unregister(
    tasks: &dyn Tasks,
    name: &str,
    verify_relay_exit: impl FnOnce() -> Result<()>,
) -> Result<bool> {
    if !own_task_exists(tasks, name)? {
        verify_relay_exit()?;
        return Ok(false);
    }
    let enabled = tasks.enabled(name).with_context(|| {
        format!(
            "read relay task `{name}` enabled state in Task Scheduler, then retry; nothing disabled"
        )
    })?;
    let removal = (|| -> Result<()> {
        tasks.set_enabled(name, false).with_context(|| {
            format!("disable relay task `{name}` with `schtasks /Change /TN {name} /DISABLE` before stopping it")
        })?;
        tasks.end_for_uninstall(name).with_context(|| {
            format!("stop the relay scheduled task `{name}` before deleting it")
        })?;
        // /End can stop the console host while its pre-pipe child is still running.
        verify_relay_exit()?;
        delete_verified(tasks, name).with_context(|| {
            format!("delete disabled relay task `{name}` with `schtasks /Delete /TN {name} /F`")
        })?;
        tasks.confirm_stopped_for_uninstall(name).with_context(|| {
            format!("confirm relay task `{name}` and its control pipe stopped after deletion")
        })?;
        Ok(())
    })();
    if let Err(error) = removal {
        // Restore only a registration that still exists. Never recreate a deleted task.
        let action = if enabled { "ENABLE" } else { "DISABLE" };
        let restored = if enabled {
            "re-enabled"
        } else {
            "kept disabled"
        };
        let recovery = match tasks.exists(name) {
            Ok(Presence::Absent) => format!("`{name}` already deleted"),
            Ok(Presence::Present) => match tasks.set_enabled(name, enabled) {
                Ok(()) => format!("{restored} `{name}`"),
                Err(error) => format!(
                    "could not restore `{name}` enabled={enabled}: {error:#}; run `schtasks /Change /TN {name} /{action}`"
                ),
            },
            other => format!(
                "could not confirm/restore `{name}` ({other:?}); check `schtasks /Query /TN {name}` and run `schtasks /Change /TN {name} /{action}`"
            ),
        };
        return Err(error).context(format!(
            "best-effort task enabled-state restore: {recovery}"
        ));
    }
    Ok(true)
}

/// Whether a version can manage a SID-named task.
pub fn uses_sid_names(version: &str) -> bool {
    version
        .trim_start_matches('v')
        .split(['.', '-', '+'])
        .next()
        .and_then(|major| major.parse::<u64>().ok())
        .is_some_and(|major| major >= 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const NAME: &str = "wsmp-relay-S-1-5-21-1001";

    struct FakeTasks {
        presence: Cell<Presence>,
        enabled: Cell<bool>,
        calls: RefCell<Vec<&'static str>>,
        failure: &'static str,
    }

    impl FakeTasks {
        fn new(failure: &'static str) -> Self {
            Self {
                presence: Cell::new(Presence::Present),
                enabled: Cell::new(true),
                calls: RefCell::new(Vec::new()),
                failure,
            }
        }
    }

    impl Tasks for FakeTasks {
        fn exists(&self, _: &str) -> Result<Presence> {
            anyhow::ensure!(self.failure != "query", "cannot query Task Scheduler");
            Ok(self.presence.get())
        }
        #[cfg(windows)]
        fn definition(&self, _: &str) -> Option<String> {
            None
        }
        fn enabled(&self, _: &str) -> Result<bool> {
            anyhow::ensure!(self.failure != "read", "cannot read enabled state");
            Ok(self.enabled.get())
        }
        fn set_enabled(&self, _: &str, enabled: bool) -> Result<()> {
            self.calls
                .borrow_mut()
                .push(if enabled { "enable" } else { "disable" });
            anyhow::ensure!(enabled || self.failure != "disable", "cannot disable task");
            anyhow::ensure!(!enabled || self.failure != "restore", "cannot restore task");
            self.enabled.set(enabled);
            Ok(())
        }
        fn end_for_uninstall(&self, _: &str) -> Result<()> {
            assert!(!self.enabled.get(), "disable before stopping");
            self.calls.borrow_mut().push("stop");
            anyhow::ensure!(
                !matches!(self.failure, "stop" | "restore"),
                "relay did not stop"
            );
            Ok(())
        }
        fn confirm_stopped_for_uninstall(&self, _: &str) -> Result<()> {
            self.calls.borrow_mut().push("confirm");
            anyhow::ensure!(self.failure != "confirm", "relay still running");
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<()> {
            assert!(!self.enabled.get(), "keep the task disabled until deletion");
            self.calls.borrow_mut().push("delete");
            anyhow::ensure!(self.failure != "delete", "cannot delete task");
            if self.failure != "retained" {
                self.presence.set(Presence::Absent);
            }
            Ok(())
        }
    }

    #[test]
    fn sid_task_and_downgrade_checks() {
        assert_eq!(task_name(RELAY_PREFIX, "S-1-5-21-1001"), NAME);
        assert!(csv_lists_task(
            &format!(r#""\{}","Ready""#, NAME.to_uppercase()),
            NAME
        ));
        assert!(!csv_lists_task(
            &format!(r#""\subfolder\{NAME}","Ready""#),
            NAME
        ));
        for version in ["1.0.0", "v1.2.3-rc.1", "2.0.0"] {
            assert!(uses_sid_names(version));
        }
        for version in ["0.4.3", "0.9.9", "", "main"] {
            assert!(!uses_sid_names(version));
        }
    }

    #[test]
    fn uninstall_disables_the_task_before_stopping_and_deleting_it() {
        let tasks = FakeTasks::new("");
        assert!(unregister(&tasks, NAME, || Ok(())).expect("uninstall"));
        assert_eq!(
            *tasks.calls.borrow(),
            ["disable", "stop", "delete", "confirm"]
        );
        assert_eq!(tasks.presence.get(), Presence::Absent);
    }

    #[test]
    fn uninstall_refuses_missing_status_or_enabled_state_before_mutation() {
        for failure in ["query", "read"] {
            let tasks = FakeTasks::new(failure);
            assert!(unregister(&tasks, NAME, || Ok(())).is_err());
            assert!(tasks.calls.borrow().is_empty());
        }
        let tasks = FakeTasks::new("");
        tasks.presence.set(Presence::Unreadable);
        assert!(unregister(&tasks, NAME, || Ok(())).is_err());
        assert!(tasks.calls.borrow().is_empty());
        tasks.presence.set(Presence::Absent);
        assert!(!unregister(&tasks, NAME, || Ok(())).expect("absent"));
        assert!(unregister(&tasks, NAME, || anyhow::bail!("relay survived")).is_err());
    }

    #[test]
    fn failed_uninstall_restores_the_original_state_of_the_task_if_still_registered() {
        for failure in ["disable", "stop", "delete", "retained"] {
            let tasks = FakeTasks::new(failure);
            let error = unregister(&tasks, NAME, || Ok(())).expect_err(failure);
            assert!(format!("{error:#}").contains("re-enabled"));
            assert!(tasks.enabled.get());
            assert_eq!(tasks.presence.get(), Presence::Present);
        }
        let tasks = FakeTasks::new("stop");
        tasks.enabled.set(false);
        let error = unregister(&tasks, NAME, || Ok(())).expect_err("stop failed");
        assert!(format!("{error:#}").contains("kept disabled"));
        assert!(!tasks.enabled.get());
        let tasks = FakeTasks::new("restore");
        let error = unregister(&tasks, NAME, || Ok(())).expect_err("restore failed");
        assert!(format!("{error:#}").contains("could not restore"));
        let tasks = FakeTasks::new("confirm");
        let error = unregister(&tasks, NAME, || Ok(())).expect_err("confirmation failed");
        assert!(format!("{error:#}").contains("already deleted"));
        assert!(!tasks.calls.borrow().contains(&"enable"));
    }

    #[test]
    fn a_surviving_child_or_failed_process_query_prevents_task_deletion() {
        for failure in [
            "relay process pid 42 is still running",
            "Win32_Process query failed",
        ] {
            let tasks = FakeTasks::new("");
            let error = unregister(&tasks, NAME, || {
                assert_eq!(*tasks.calls.borrow(), ["disable", "stop"]);
                anyhow::bail!("{failure}")
            })
            .expect_err("relay exit not verified");
            assert!(format!("{error:#}").contains(failure));
            assert_eq!(*tasks.calls.borrow(), ["disable", "stop", "enable"]);
            assert_eq!(tasks.presence.get(), Presence::Present);
        }
    }
}
