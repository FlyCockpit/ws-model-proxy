//! Uninstall's Windows dead-man removal. Ordinary rollback self-removal
//! must never end the running task that is doing the cleanup.
use anyhow::Result;
use std::time::{Duration, Instant};

pub(super) trait Task {
    fn running(&self, name: &str) -> Result<bool>;
    fn end(&self, name: &str) -> Result<()>;
    /// Delete and verify that the registration is gone.
    fn delete(&self, name: &str) -> Result<()>;
}

pub(super) fn stop_and_delete(task: &dyn Task, name: &str, wait: Duration) -> Result<()> {
    if task.running(name)? {
        task.end(name)?;
        let until = Instant::now() + wait;
        while task.running(name)? {
            anyhow::ensure!(
                Instant::now() < until,
                "update dead-man task `{name}` did not stop"
            );
            std::thread::sleep(super::POLL);
        }
    }
    task.delete(name)
}

#[cfg(windows)]
impl Task for super::ScheduledTask {
    fn running(&self, name: &str) -> Result<bool> {
        Self::task_running(name)
    }
    fn end(&self, name: &str) -> Result<()> {
        let (ok, output) = Self::schtasks(&["/End", "/TN", name])?;
        // The instance may have exited between the query and /End. A fresh
        // state query must confirm that before a refused /End is accepted.
        anyhow::ensure!(
            ok || !Self::task_running(name)?,
            "ending update dead-man task `{name}` failed: {}",
            output.trim()
        );
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<()> {
        crate::host::service::task_names::delete_verified(
            &crate::host::service::task_scheduler::SystemTasks,
            name,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;

    struct Fake {
        states: RefCell<VecDeque<Result<bool>>>,
        calls: RefCell<Vec<&'static str>>,
        fail: &'static str,
    }
    impl Task for Fake {
        fn running(&self, _: &str) -> Result<bool> {
            self.calls.borrow_mut().push("running");
            self.states.borrow_mut().pop_front().expect("state")
        }
        fn end(&self, _: &str) -> Result<()> {
            self.calls.borrow_mut().push("end");
            anyhow::ensure!(self.fail != "end", "end refused");
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<()> {
            self.calls.borrow_mut().push("delete/verify");
            anyhow::ensure!(self.fail != "delete", "delete refused or still registered");
            Ok(())
        }
    }
    fn fake(states: Vec<Result<bool>>, fail: &'static str) -> Fake {
        Fake {
            states: RefCell::new(states.into()),
            calls: RefCell::new(vec![]),
            fail,
        }
    }
    #[test]
    fn uninstall_ends_a_running_task_before_deleting_and_verifying() {
        let task = fake(vec![Ok(true), Ok(false)], "");
        stop_and_delete(&task, "deadman", Duration::ZERO).expect("removed");
        assert_eq!(
            *task.calls.borrow(),
            ["running", "end", "running", "delete/verify"]
        );
        let task = fake(vec![Ok(false)], "");
        stop_and_delete(&task, "deadman", Duration::ZERO).expect("pending removed");
        assert_eq!(*task.calls.borrow(), ["running", "delete/verify"]);
    }
    #[test]
    fn failed_query_end_wait_or_delete_stops_the_sequence() {
        for (states, fail, expected) in [
            (
                vec![Err(anyhow::anyhow!("query failed"))],
                "",
                vec!["running"],
            ),
            (vec![Ok(true)], "end", vec!["running", "end"]),
            (
                vec![Ok(true), Err(anyhow::anyhow!("query failed"))],
                "",
                vec!["running", "end", "running"],
            ),
            (
                vec![Ok(true), Ok(true)],
                "",
                vec!["running", "end", "running"],
            ),
            (
                vec![Ok(true), Ok(false)],
                "delete",
                vec!["running", "end", "running", "delete/verify"],
            ),
        ] {
            let task = fake(states, fail);
            assert!(stop_and_delete(&task, "deadman", Duration::ZERO).is_err());
            assert_eq!(*task.calls.borrow(), expected);
        }
    }
}
