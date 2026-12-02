//! Verified relay termination for uninstall. Restart and update keep their
//! existing best-effort stop; deleting a service requires a confirmed exit.
use anyhow::{Context, Result};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(200);

pub(super) trait RelayStop {
    fn request_stop(&mut self) -> Result<()>;
    fn pipe_gone(&mut self) -> Result<bool>;
    fn running(&mut self, name: &str) -> Result<bool>;
    fn end(&mut self, name: &str) -> Result<()>;
    fn now(&self) -> Instant;
    fn sleep(&mut self, pause: Duration);
}

pub(super) fn stop(relay: &mut dyn RelayStop, name: &str) -> Result<()> {
    relay
        .request_stop()
        .context("stop the relay through its control pipe")?;
    let grace = relay.now() + crate::process::shutdown::SHUTDOWN_DEADLINE * 2;
    while !relay
        .pipe_gone()
        .context("check whether the relay control pipe is gone")?
    {
        if relay.now() >= grace {
            break;
        }
        relay.sleep(POLL);
    }
    if relay.running(name)? {
        // Accept a failed /End only if the task exited between calls.
        if let Err(error) = relay.end(name)
            && relay.running(name)?
        {
            return Err(error).with_context(|| format!("end relay task `{name}`"));
        }
    }
    let deadline = relay.now() + Duration::from_secs(15);
    loop {
        let task_gone = !relay
            .running(name)
            .context("confirm the relay task has stopped")?;
        let pipe_gone = relay
            .pipe_gone()
            .context("confirm the relay control pipe is gone")?;
        if task_gone && pipe_gone {
            return Ok(());
        }
        anyhow::ensure!(
            relay.now() < deadline,
            "relay task `{name}` or its control pipe is still running; stop it before uninstalling"
        );
        relay.sleep(POLL);
    }
}

/// Recheck after deletion too: a missing pipe alone cannot prove that a
/// relay paused before binding it has exited. A deleted registration may no
/// longer expose state; the caller also verifies the actual relay processes.
pub(super) fn confirm_stopped(relay: &mut dyn RelayStop, name: &str) -> Result<()> {
    let running = relay
        .running(name)
        .context("recheck the relay task state")?;
    let pipe_gone = relay
        .pipe_gone()
        .context("recheck the relay control pipe")?;
    anyhow::ensure!(
        !running && pipe_gone,
        "relay task `{name}` or its control pipe is still running; stop it before installing again"
    );
    Ok(())
}

#[cfg(any(windows, test))]
fn task_running_state(state: &str) -> Result<bool> {
    match state.trim() {
        "Running" | "Queued" => Ok(true),
        "Ready" | "Disabled" => Ok(false),
        _ => anyhow::bail!("unknown relay task state: {}", state.trim()),
    }
}

/// After task deletion, only the pinned control pipe remains to check.
/// An updater already past its lock release can have restarted a relay just
/// before deletion. Request a stop, then wait for that pipe to disappear.
pub(super) fn stop_unregistered(relay: &mut dyn RelayStop) -> Result<()> {
    relay
        .request_stop()
        .context("stop the relay after task deletion")?;
    let deadline = relay.now() + crate::process::shutdown::SHUTDOWN_DEADLINE * 2;
    loop {
        if relay
            .pipe_gone()
            .context("confirm the relay stopped after task deletion")?
        {
            return Ok(());
        }
        anyhow::ensure!(
            relay.now() < deadline,
            "the relay control pipe is still running after task deletion; stop it before installing again"
        );
        relay.sleep(POLL);
    }
}

#[cfg(windows)]
pub(super) struct SystemStop;

#[cfg(windows)]
impl RelayStop for SystemStop {
    fn request_stop(&mut self) -> Result<()> {
        crate::process::control::request_if_running(crate::process::control::ControlCommand::Stop)?;
        Ok(())
    }
    fn pipe_gone(&mut self) -> Result<bool> {
        Ok(crate::process::control::request_if_running(
            crate::process::control::ControlCommand::Status,
        )?
        .is_none())
    }
    fn running(&mut self, name: &str) -> Result<bool> {
        // Names contain only [A-Za-z0-9._-]. Unlike restart's best-effort
        // query, an unreadable or unknown scheduler state must be an error.
        let script = format!("(Get-ScheduledTask -TaskName '{name}' -ErrorAction Stop).State");
        let argv = ["-NoProfile", "-NonInteractive", "-Command", &script].map(str::to_string);
        let (ok, stdout, stderr) = crate::process::bounded_run::management::run_bounded_split(
            "powershell",
            &argv,
            &[],
            crate::host::service::FINITE_COMMAND_TIMEOUT,
        )?;
        if !ok {
            // Get-ScheduledTask no longer exposes a deleted registration.
            // Only a confirmed not-found (not an access/query failure) is gone.
            use super::task_names::{Presence, Tasks};
            if super::SystemTasks.exists(name)? == Presence::Absent {
                return Ok(false);
            }
            anyhow::bail!("querying relay task `{name}` failed: {}", stderr.trim());
        }
        task_running_state(&stdout).with_context(|| format!("query relay task `{name}`"))
    }
    fn end(&mut self, name: &str) -> Result<()> {
        super::schtasks(&["/End", "/TN", name]).map(|_| ())
    }
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&mut self, pause: Duration) {
        std::thread::sleep(pause);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        now: Instant,
        calls: Vec<&'static str>,
        failure: &'static str,
        task_running: bool,
        pipe_present: bool,
    }
    impl Fake {
        fn new(failure: &'static str) -> Self {
            Self {
                now: Instant::now(),
                calls: vec![],
                failure,
                task_running: true,
                pipe_present: true,
            }
        }
        fn step(&mut self, step: &'static str) -> Result<()> {
            self.calls.push(step);
            anyhow::ensure!(self.failure != step, "{step} failed");
            let verifying = self.calls.contains(&"end");
            anyhow::ensure!(
                !(verifying
                    && ((step == "pipe" && self.failure == "confirm pipe")
                        || (step == "query" && self.failure == "confirm query"))),
                "{} failed",
                self.failure
            );
            Ok(())
        }
    }
    impl RelayStop for Fake {
        fn request_stop(&mut self) -> Result<()> {
            self.step("stop")?;
            self.pipe_present = self.failure == "relay survives";
            Ok(())
        }
        fn pipe_gone(&mut self) -> Result<bool> {
            self.step("pipe")?;
            Ok(!self.pipe_present)
        }
        fn running(&mut self, _: &str) -> Result<bool> {
            self.step("query")?;
            Ok(self.task_running)
        }
        fn end(&mut self, _: &str) -> Result<()> {
            self.step("end")?;
            self.task_running = self.failure == "task survives";
            if self.failure == "exited during end" {
                anyhow::bail!("end raced exit");
            }
            Ok(())
        }
        fn now(&self) -> Instant {
            self.now
        }
        fn sleep(&mut self, pause: Duration) {
            self.now += pause;
        }
    }
    #[test]
    fn a_task_paused_before_binding_its_pipe_must_still_stop() {
        for state in ["Running", "Queued"] {
            assert!(task_running_state(state).expect("active"));
            let mut relay = Fake::new("");
            relay.pipe_present = false;
            stop(&mut relay, "relay").expect("pre-pipe task ended");
            assert!(relay.calls.contains(&"end"));
            assert!(!relay.task_running);
            let mut relay = Fake::new("task survives");
            relay.pipe_present = false;
            let start = relay.now;
            assert!(stop(&mut relay, "relay").is_err());
            assert!(relay.now.duration_since(start) >= Duration::from_secs(15));
        }
        for state in ["Ready", "Disabled"] {
            assert!(!task_running_state(state).expect("stopped"));
        }
        assert!(task_running_state("unknown").is_err());
    }

    #[test]
    fn post_delete_confirmation_checks_task_state_even_with_no_pipe() {
        let mut relay = Fake::new("");
        relay.pipe_present = false;
        assert!(confirm_stopped(&mut relay, "relay").is_err());
        assert_eq!(relay.calls, ["query", "pipe"]);
        relay.task_running = false;
        confirm_stopped(&mut relay, "relay").expect("absent/stopped");
        relay.pipe_present = true;
        assert!(confirm_stopped(&mut relay, "relay").is_err());
        for failure in ["query", "pipe"] {
            let mut relay = Fake::new(failure);
            assert!(confirm_stopped(&mut relay, "relay").is_err());
        }
    }

    #[test]
    fn final_stop_after_task_deletion_checks_the_pipe_without_querying_a_deleted_task() {
        let mut relay = Fake::new("");
        stop_unregistered(&mut relay).expect("late relay stopped");
        assert_eq!(relay.calls, ["stop", "pipe"]);
        assert!(!relay.pipe_present);
        for failure in ["stop", "pipe", "relay survives"] {
            let mut relay = Fake::new(failure);
            let error = format!("{:#}", stop_unregistered(&mut relay).expect_err(failure));
            assert!(error.contains("after task deletion"), "{error}");
            assert!(
                relay
                    .calls
                    .iter()
                    .all(|call| matches!(*call, "stop" | "pipe"))
            );
        }
    }

    #[test]
    fn stop_confirms_both_scheduler_and_control_pipe_before_success() {
        let mut relay = Fake::new("");
        stop(&mut relay, "relay").expect("stopped");
        assert_eq!(
            relay.calls,
            ["stop", "pipe", "query", "end", "query", "pipe"]
        );
        let mut relay = Fake::new("exited during end");
        stop(&mut relay, "relay").expect("already exited");
        let mut relay = Fake::new("");
        relay.task_running = false;
        stop(&mut relay, "relay").expect("already stopped");
        assert!(!relay.calls.contains(&"end"));
    }
    #[test]
    fn stop_propagates_errors_and_refuses_either_surviving_process() {
        for failure in [
            "stop",
            "pipe",
            "query",
            "end",
            "confirm query",
            "confirm pipe",
            "task survives",
            "relay survives",
        ] {
            let mut relay = Fake::new(failure);
            let error = format!("{:#}", stop(&mut relay, "relay").expect_err(failure));
            assert!(
                error.contains(failure) || error.contains("still running"),
                "{failure}: {error}"
            );
        }
    }
}
