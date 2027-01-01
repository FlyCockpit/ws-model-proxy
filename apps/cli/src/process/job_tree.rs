//! The Windows enforcement point for bounded children. The owner retains the
//! wrapper for the entire run, even after the root exits; registries retain
//! clones solely so shutdown can terminate the job from another thread.
//!
//! Lock order: callers release registry locks before acquiring a job lock.
//! A job lock covers only pipe extraction or nonblocking OS calls. Never read
//! a pipe, sleep, or wait for process exit while holding it. Poisoned locks
//! remain usable; shutdown retries contended locks only until its deadline.
//!
//! Tokio is used synchronously, without a runtime. No async wait or pipe I/O
//! is polled, so Windows Child::waiting stays None. ChildDropGuard only calls
//! std Child::kill; dropping the job closes its handles without waiting.

use std::io;
use std::os::windows::io::BorrowedHandle;
use std::process::{ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use process_wrap::tokio::{
    ChildWrapper as TokioChildWrapper, CommandWrap as TokioCommandWrap, CommandWrapper,
    CreationFlags, KillOnDrop,
};
use windows::Win32::System::Threading::{CREATE_SUSPENDED, PROCESS_CREATION_FLAGS};

const LOCK_GRACE: Duration = Duration::from_millis(200);
const POLL: Duration = Duration::from_millis(5);
const REAPER_POLL_MAX: Duration = Duration::from_millis(250);

pub(crate) fn lock_until<T>(lock: &Mutex<T>, until: Instant) -> io::Result<MutexGuard<'_, T>> {
    loop {
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < until => {
                thread::sleep(Duration::from_millis(1));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "job lock is busy",
                ));
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct JobTree {
    child: Arc<Mutex<Box<dyn TokioChildWrapper>>>,
    pid: u32,
}

impl JobTree {
    #[cfg(test)]
    pub(crate) fn id(&self) -> u32 {
        self.pid
    }

    #[cfg(test)]
    pub(crate) fn with_test_pid(mut self, pid: u32) -> Self {
        self.pid = pid;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_job_lock(&self, while_locked: impl FnOnce()) {
        let _guard = lock_until(&self.child, Instant::now()).expect("test job lock");
        while_locked();
    }

    /// The shared job-terminate path. Never use wrapper.kill()/wait(): those
    /// wait for the whole job and could block a timeout or shutdown forever.
    pub(crate) fn terminate_until(&self, until: Instant) -> io::Result<()> {
        lock_until(&self.child, until)?.start_kill()
    }

    pub(crate) fn terminate(&self) -> io::Result<()> {
        self.terminate_until(Instant::now() + LOCK_GRACE)
    }
}

pub(crate) struct Child {
    job: JobTree,
    pub(crate) stdin: Option<ChildStdin>,
    pub(crate) stdout: Option<ChildStdout>,
    pub(crate) stderr: Option<ChildStderr>,
    // Set before attempting the kill; a cleanup owner must retry even when
    // the root already exited. Root exit says nothing about descendants.
    terminate_pending: bool,
    #[cfg(test)]
    terminate_on_drop: bool,
}

impl Child {
    pub(crate) fn id(&self) -> u32 {
        self.job.pid
    }

    pub(crate) fn job(&self) -> JobTree {
        self.job.clone()
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        // `AssignedJobChild::try_wait` delegates directly to the root child
        // without waiting for descendants in the job (and associates no IOCP).
        lock_until(&self.job.child, Instant::now())?.try_wait()
    }

    /// Bounded termination enforcement for finish. Failure leaves durable
    /// intent on the child, which moves with it to the cleanup owner.
    pub(crate) fn ensure_terminated(&mut self, until: Instant) -> bool {
        self.terminate_pending = true;
        loop {
            if self.job.terminate_until(until).is_ok() {
                self.terminate_pending = false;
                return true;
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            thread::sleep(remaining.min(POLL));
        }
    }

    /// Only the background reaper calls this. It retains the registration
    /// and Budget permit until any pending termination is issued and the
    /// root is reaped, without pinning a registry or job lock across sleep.
    pub(crate) fn wait(&mut self) -> io::Result<ExitStatus> {
        let mut poll = POLL;
        loop {
            if self.terminate_pending && !self.ensure_terminated(Instant::now()) {
                // Keep kill retries responsive; backoff is for an already
                // terminated root stuck in kernel I/O, not a pending kill.
                thread::sleep(POLL);
                continue;
            }
            match self.try_wait() {
                Ok(Some(status)) => return Ok(status),
                Ok(None) => {}
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Err(error),
            }
            thread::sleep(poll);
            poll = (poll * 2).min(REAPER_POLL_MAX);
        }
    }

    #[cfg(test)]
    fn drop_wrapper_without_termination(mut self) {
        assert_eq!(
            Arc::strong_count(&self.job.child),
            1,
            "registry still owns job"
        );
        // Only the test can bypass owner termination. Dropping the sole Arc
        // drops the boxed Tokio wrapper and closes its job handle directly.
        self.terminate_on_drop = false;
        drop(self);
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        #[cfg(test)]
        if !self.terminate_on_drop {
            return;
        }
        // Also handles early errors, unwind, and session Drop while registry
        // clones remain live. Explicit kills use the shared enforcement point;
        // the last wrapper drop also closes the job with kill-on-close.
        let _ = self.job.terminate();
    }
}

fn child_process_handle(child: &dyn TokioChildWrapper) -> Option<BorrowedHandle<'_>> {
    child
        .process_handle()
        .or_else(|| child.try_inner_child().and_then(|c| c.process_handle()))
}

/// Spawns the root suspended, assigns it to an anonymous [`wsmp_windows::ChildJob`]
/// (with no I/O completion port), and resumes its threads.
///
/// Unlike `process_wrap::tokio::JobObject`, this never associates a completion
/// port (preventing unbounded kernel notification buildup in long-lived
/// terminals) and lets `try_wait()` observe root exit immediately even while
/// descendants remain in the job.
#[derive(Clone, Copy, Debug)]
struct AssignedJob;

impl CommandWrapper for AssignedJob {
    fn pre_spawn(
        &mut self,
        command: &mut tokio::process::Command,
        core: &TokioCommandWrap,
    ) -> io::Result<()> {
        let user_flags = core
            .get_wrap::<CreationFlags>()
            .map_or(PROCESS_CREATION_FLAGS(0), |flags| flags.0);
        command.creation_flags((user_flags | CREATE_SUSPENDED).0);
        Ok(())
    }

    fn wrap_child(
        &mut self,
        mut inner: Box<dyn TokioChildWrapper>,
        core: &TokioCommandWrap,
    ) -> io::Result<Box<dyn TokioChildWrapper>> {
        let kill_on_drop = core.has_wrap::<KillOnDrop>();
        let resume_after_assignment = !core
            .get_wrap::<CreationFlags>()
            .is_some_and(|flags| flags.0.contains(CREATE_SUSPENDED));

        let job = {
            match child_process_handle(inner.as_ref()) {
                None => Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "child wrapper does not expose a Windows process handle",
                )),
                Some(handle) => wsmp_windows::ChildJob::create_and_assign(handle, kill_on_drop)
                    .and_then(|job| {
                        if resume_after_assignment
                            && let Err(error) = wsmp_windows::resume_process_threads(handle)
                        {
                            let _ = job.terminate(1);
                            return Err(error);
                        }
                        Ok(job)
                    }),
            }
        };

        let job = match job {
            Ok(job) => job,
            Err(error) => {
                let _ = inner.start_kill();
                return Err(error);
            }
        };

        Ok(Box::new(AssignedJobChild { inner, job }))
    }
}

#[derive(Debug)]
struct AssignedJobChild {
    inner: Box<dyn TokioChildWrapper>,
    job: wsmp_windows::ChildJob,
}

impl TokioChildWrapper for AssignedJobChild {
    fn inner(&self) -> &dyn TokioChildWrapper {
        self.inner.as_ref()
    }

    fn inner_mut(&mut self) -> &mut dyn TokioChildWrapper {
        self.inner.as_mut()
    }

    fn into_inner(self: Box<Self>) -> Box<dyn TokioChildWrapper> {
        let Self { inner, job } = *self;
        // Leak the job handle if unwrapped so closing it does not kill the
        // child when `KillOnDrop` was set; `job_tree` never calls `into_inner`.
        std::mem::forget(job);
        inner
    }

    fn process_handle(&self) -> Option<BorrowedHandle<'_>> {
        child_process_handle(self.inner.as_ref())
    }

    fn start_kill(&mut self) -> io::Result<()> {
        self.job.terminate(1)
    }

    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.inner.try_wait()
    }
}

pub(crate) fn spawn(command: Command) -> io::Result<Child> {
    spawn_with(command, |_| {})
}

/// [`spawn`] with a hidden console of its own (`CREATE_NO_WINDOW`), for commands: what they
/// change in their console (PowerShell's UTF-8 output sets the code page) never reaches the
/// terminal running `wsmp run` or a command running alongside. Flags set on `command` itself
/// would be lost: the job wrapper sets the creation flags.
pub(crate) fn spawn_hidden(command: Command) -> io::Result<Child> {
    use windows::Win32::System::Threading::CREATE_NO_WINDOW;
    spawn_with(command, |wrap| {
        wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
    })
}

fn spawn_with(
    command: Command,
    configure: impl FnOnce(&mut TokioCommandWrap),
) -> io::Result<Child> {
    let mut command = TokioCommandWrap::from(tokio::process::Command::from(command));
    configure(&mut command);
    // `AssignedJob` creates the root suspended, assigns it to a kill-on-close
    // job without a completion port, then resumes it. Its failure paths
    // terminate the suspended root; there is no bare-spawn fallback.
    let mut wrapped = command.wrap(AssignedJob).wrap(KillOnDrop).spawn()?;
    let Some(pid) = wrapped.id() else {
        let _ = wrapped.start_kill();
        return Err(io::Error::other("job child has no process ID"));
    };
    // Windows spawn/stdio only wrap std handles. Convert before any async I/O
    // can start so all reads stay synchronous and require no Tokio runtime.
    // On conversion errors the wrapper drops, closing the kill-on-close job.
    let stdin = wrapped
        .stdin()
        .take()
        .map(|pipe| pipe.into_owned_handle().map(ChildStdin::from))
        .transpose()?;
    let stdout = wrapped
        .stdout()
        .take()
        .map(|pipe| pipe.into_owned_handle().map(ChildStdout::from))
        .transpose()?;
    let stderr = wrapped
        .stderr()
        .take()
        .map(|pipe| pipe.into_owned_handle().map(ChildStderr::from))
        .transpose()?;
    Ok(Child {
        job: JobTree {
            child: Arc::new(Mutex::new(wrapped)),
            pid,
        },
        stdin,
        stdout,
        stderr,
        terminate_pending: false,
        #[cfg(test)]
        terminate_on_drop: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows_test_tree::{Tree, assert_dead, process_exists};
    use std::sync::atomic::{AtomicU32, Ordering};

    #[derive(Debug)]
    struct DelayedExit {
        inner: Box<dyn TokioChildWrapper>,
        remaining: usize,
        polls: Arc<Mutex<Vec<Instant>>>,
    }

    impl TokioChildWrapper for DelayedExit {
        fn inner(&self) -> &dyn TokioChildWrapper {
            self.inner.as_ref()
        }
        fn inner_mut(&mut self) -> &mut dyn TokioChildWrapper {
            self.inner.as_mut()
        }
        fn into_inner(self: Box<Self>) -> Box<dyn TokioChildWrapper> {
            self.inner
        }
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            lock_until(&self.polls, Instant::now())
                .expect("poll log")
                .push(Instant::now());
            if self.remaining > 0 {
                self.remaining -= 1;
                Ok(None)
            } else {
                self.inner.try_wait()
            }
        }
    }

    #[derive(Debug)]
    struct DelayExit {
        remaining: usize,
        polls: Arc<Mutex<Vec<Instant>>>,
    }

    impl CommandWrapper for DelayExit {
        fn wrap_child(
            &mut self,
            inner: Box<dyn TokioChildWrapper>,
            _: &TokioCommandWrap,
        ) -> io::Result<Box<dyn TokioChildWrapper>> {
            Ok(Box::new(DelayedExit {
                inner,
                remaining: self.remaining,
                polls: Arc::clone(&self.polls),
            }))
        }
    }

    #[test]
    fn reaper_poll_backoff_is_bounded_and_releases_the_job_lock() {
        // Immediate exit preserves normal cleanup. Growth/cap rows fail with
        // the old fixed 5 ms loop; expected intervals describe the wakeup
        // budget, measured through the actual Child::wait production loop.
        // The lock has a pass of its own: a probe that collides with a poll
        // makes the reaper skip one, which doubles the measured interval.
        for (intervals, probe_lock) in [
            (&[][..], false),
            (&[5, 10, 20, 40][..], false),
            (&[5, 10, 20, 40, 80, 160, 250, 250][..], false),
            (&[5, 10, 20, 40, 80, 160, 250, 250][..], true),
        ] {
            let polls = Arc::new(Mutex::new(Vec::new()));
            let mut command = Command::new("cmd");
            command.args(["/C", "exit 0"]);
            let mut child = spawn_with(command, |command| {
                command.wrap(DelayExit {
                    remaining: intervals.len(),
                    polls: Arc::clone(&polls),
                });
            })
            .expect("delayed status job");
            assert!(
                !child.terminate_pending,
                "a new child must not request termination"
            );
            thread::sleep(Duration::from_millis(100));
            let job = child.job();
            let waiter = thread::spawn(move || child.wait().expect("reaper exit"));
            let until = Instant::now() + Duration::from_secs(5);
            while !waiter.is_finished() {
                assert!(Instant::now() < until, "reaper unbounded");
                if probe_lock {
                    drop(
                        lock_until(&job.child, Instant::now() + Duration::from_millis(100))
                            .expect("job lock released between polls"),
                    );
                }
                thread::sleep(Duration::from_millis(25));
            }
            assert!(waiter.join().expect("reaper thread").success());
            let polls = lock_until(&polls, Instant::now()).expect("poll log");
            assert!(polls.len() > intervals.len());
            for (pair, millis) in polls.windows(2).zip(intervals) {
                let elapsed = pair[1].duration_since(pair[0]);
                assert!(
                    elapsed >= Duration::from_millis(*millis),
                    "poll interval {millis}: {elapsed:?}"
                );
                assert!(
                    probe_lock || elapsed < REAPER_POLL_MAX + Duration::from_millis(250),
                    "backoff exceeded cap: {elapsed:?}"
                );
            }
        }
    }

    /// Force JobObject's assignment setup to fail after the suspended spawn.
    /// This terminal wrapper deliberately exposes no native process handle.
    #[derive(Debug)]
    struct MissingHandle(Box<dyn TokioChildWrapper>);

    impl TokioChildWrapper for MissingHandle {
        fn inner(&self) -> &dyn TokioChildWrapper {
            self
        }
        fn inner_mut(&mut self) -> &mut dyn TokioChildWrapper {
            self
        }
        fn into_inner(self: Box<Self>) -> Box<dyn TokioChildWrapper> {
            self
        }
        fn id(&self) -> Option<u32> {
            self.0.id()
        }
        fn stdout(&mut self) -> &mut Option<tokio::process::ChildStdout> {
            self.0.stdout()
        }
        fn stderr(&mut self) -> &mut Option<tokio::process::ChildStderr> {
            self.0.stderr()
        }
        fn start_kill(&mut self) -> io::Result<()> {
            self.0.start_kill()
        }
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            self.0.try_wait()
        }
    }

    #[derive(Debug)]
    struct FailAssignment(Arc<AtomicU32>);

    impl CommandWrapper for FailAssignment {
        fn wrap_child(
            &mut self,
            inner: Box<dyn TokioChildWrapper>,
            _: &TokioCommandWrap,
        ) -> io::Result<Box<dyn TokioChildWrapper>> {
            self.0
                .store(inner.id().expect("spawned PID"), Ordering::SeqCst);
            Ok(Box::new(MissingHandle(inner)))
        }
    }

    #[derive(Debug)]
    struct MissingId(Box<dyn TokioChildWrapper>);

    impl TokioChildWrapper for MissingId {
        fn inner(&self) -> &dyn TokioChildWrapper {
            self.0.as_ref()
        }
        fn inner_mut(&mut self) -> &mut dyn TokioChildWrapper {
            self.0.as_mut()
        }
        fn into_inner(self: Box<Self>) -> Box<dyn TokioChildWrapper> {
            self.0
        }
        fn process_handle(&self) -> Option<std::os::windows::io::BorrowedHandle<'_>> {
            self.0.process_handle()
        }
        fn id(&self) -> Option<u32> {
            None
        }
    }

    #[derive(Debug)]
    struct HideId(Arc<AtomicU32>);

    impl CommandWrapper for HideId {
        fn wrap_child(
            &mut self,
            inner: Box<dyn TokioChildWrapper>,
            _: &TokioCommandWrap,
        ) -> io::Result<Box<dyn TokioChildWrapper>> {
            self.0
                .store(inner.id().expect("spawned PID"), Ordering::SeqCst);
            Ok(Box::new(MissingId(inner)))
        }
    }

    #[test]
    fn failed_job_setup_never_resumes_or_leaves_the_suspended_root_alive() {
        let tree = Tree::new();
        let pid = Arc::new(AtomicU32::new(0));
        let mut command = Command::new("cmd");
        command.args(tree.command("hang"));
        let result = spawn_with(command, |command| {
            command.wrap(FailAssignment(Arc::clone(&pid)));
        });
        let pid = pid.load(Ordering::SeqCst);
        if pid > 0 {
            // Cleanup can also reach a suspended root if a failure-path kill
            // is removed: that root cannot write its own marker yet.
            std::fs::write(&tree.root, pid.to_string()).expect("cleanup PID");
        }
        if result.is_ok() {
            // If the JobObject guard is removed, let the fixture record the
            // grandchild before the assertion fails, so Drop can clean it up.
            let _ = tree.read_marker();
        }
        assert!(result.is_err(), "job setup failure must fail closed");
        assert!(!tree.marker.exists(), "a child ran before job assignment");
        assert!(
            pid > 0,
            "failure injection did not reach the suspended root"
        );
        assert_dead(pid);
    }

    #[test]
    fn owner_drop_kills_the_tree_even_while_a_registry_clone_is_alive() {
        let tree = Tree::new();
        let mut command = Command::new("cmd");
        command.args(tree.command("detach"));
        let child = spawn(command).expect("job spawn");
        let registry_clone = child.job();
        let grandchild = tree.read_marker().parse().expect("grandchild PID");
        drop(child);
        assert_dead(grandchild);
        drop(registry_clone);
    }

    #[test]
    fn a_missing_child_id_fails_closed_and_kills_the_assigned_root() {
        let tree = Tree::new();
        let pid = Arc::new(AtomicU32::new(0));
        let mut command = Command::new("cmd");
        command.args(tree.command("hang"));
        let result = spawn_with(command, |command| {
            command.wrap(HideId(Arc::clone(&pid)));
        });
        let pid = pid.load(Ordering::SeqCst);
        assert!(pid > 0, "failure injection did not reach the root");
        std::fs::write(&tree.root, pid.to_string()).expect("cleanup PID");
        assert!(result.is_err(), "a missing PID must fail closed");
        assert_dead(pid);
        if tree.marker.exists() {
            assert_dead(tree.read_marker().parse().expect("grandchild PID"));
        }
    }

    #[test]
    fn piped_output_can_be_read_synchronously_without_a_runtime() {
        use std::io::Read;
        use std::process::Stdio;

        let mut command = Command::new("cmd");
        command
            .args(["/C", "echo stdout & echo stderr 1>&2"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = spawn(command).expect("job spawn without a runtime");
        let until = Instant::now() + Duration::from_secs(5);
        while child.try_wait().expect("root status").is_none() {
            assert!(Instant::now() < until, "root did not exit");
            thread::sleep(POLL);
        }
        let mut stdout = String::new();
        let mut stderr = String::new();
        child
            .stdout
            .take()
            .expect("std stdout pipe")
            .read_to_string(&mut stdout)
            .expect("synchronous stdout read");
        child
            .stderr
            .take()
            .expect("std stderr pipe")
            .read_to_string(&mut stderr)
            .expect("synchronous stderr read");
        assert_eq!(stdout.trim(), "stdout");
        assert_eq!(stderr.trim(), "stderr");
    }

    #[test]
    fn root_exit_is_observed_and_cached_while_a_grandchild_stays_in_the_job() {
        let tree = Tree::new();
        let mut command = Command::new("cmd");
        command.args(tree.command("success"));
        let mut child = spawn(command).expect("job spawn without a runtime");
        let grandchild = tree.read_marker().parse().expect("grandchild PID");
        let until = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().expect("root status") {
                break status;
            }
            assert!(Instant::now() < until, "root did not exit");
            thread::sleep(POLL);
        };
        assert!(status.success(), "unexpected root exit status: {status}");
        assert!(
            process_exists(grandchild),
            "grandchild exited before job termination"
        );
        assert_eq!(
            child.try_wait().expect("cached root status"),
            Some(status),
            "cached root exit status must remain observable while descendants live"
        );
        child.job().terminate().expect("terminate surviving job");
        assert_dead(grandchild);
    }

    #[test]
    fn repeated_descendant_churn_keeps_root_polling_and_termination_responsive() {
        let dir = tempfile::tempdir().expect("churn dir");
        let done = dir.path().join("churn.done");
        let script = r#"import pathlib, subprocess, sys, time
done = pathlib.Path(sys.argv[1])
for _ in range(20):
    subprocess.run([sys.executable, '-c', 'pass'], check=True)
done.write_text('ok')
time.sleep(60)
"#;
        let script_path = dir.path().join("churn.py");
        std::fs::write(&script_path, script).expect("churn script");
        let mut command = Command::new("python");
        command.arg(&script_path).arg(&done);
        let mut child = spawn(command).expect("job spawn");
        let until = Instant::now() + Duration::from_secs(30);
        while !done.exists() {
            assert!(
                child.try_wait().expect("root status").is_none(),
                "root exited during descendant churn"
            );
            assert!(Instant::now() < until, "descendant churn did not finish");
            thread::sleep(POLL);
        }
        assert!(child.try_wait().expect("root still alive").is_none());
        let started = Instant::now();
        child.job().terminate().expect("terminate after churn");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "terminate stalled after descendant churn"
        );
        assert_dead(child.id());
    }

    #[test]
    fn tree_drop_leaves_an_unrelated_process_alone_on_pid_reuse() {
        struct Guard(std::process::Child);
        impl Drop for Guard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let unrelated = Guard(
            Command::new("python")
                .args(["-c", "import time; time.sleep(60)"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("unrelated child"),
        );
        let pid = unrelated.0.id();
        {
            let tree = Tree::new();
            std::fs::write(&tree.root, pid.to_string()).expect("fake recycled root pid");
            std::fs::write(&tree.marker, pid.to_string()).expect("fake recycled marker pid");
        }
        assert!(
            process_exists(pid),
            "Tree::drop must not terminate an unrelated process whose PID was reused"
        );
        drop(unrelated);
    }

    #[test]
    fn tree_drop_cleans_up_relative_launch_root_and_grandchild() {
        struct Guard(std::process::Child);
        impl Drop for Guard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let tree = Tree::new();
        let rel = tree.relative_command("hang");
        let parts: Vec<&str> = rel.split_whitespace().collect();
        let mut root = Guard(
            Command::new(parts[0])
                .args(&parts[1..])
                .current_dir(tree.cwd())
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("relative tree root"),
        );
        let grandchild_pid: u32 = tree.read_marker().parse().expect("grandchild PID");
        let root_pid: u32 = std::fs::read_to_string(&tree.root)
            .expect("root PID")
            .trim()
            .parse()
            .expect("root PID");
        assert!(process_exists(root_pid), "root not running");
        assert!(process_exists(grandchild_pid), "grandchild not running");
        drop(tree);
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if root.0.try_wait().expect("root status").is_some() {
                break;
            }
            assert!(
                Instant::now() < until,
                "Tree::drop did not terminate relative-launch root"
            );
            thread::sleep(POLL);
        }
        drop(root);
        assert_dead(root_pid);
        assert_dead(grandchild_pid);
    }

    #[test]
    fn closing_the_last_job_handle_kills_grandchildren_without_explicit_termination() {
        for mode in ["detach", "success"] {
            let tree = Tree::new();
            let mut command = Command::new("cmd");
            command.args(tree.command(mode));
            let mut child = spawn(command).expect("job spawn without a runtime");
            let registry_clone = child.job();
            let grandchild = tree.read_marker().parse().expect("grandchild PID");
            if mode == "success" {
                let until = Instant::now() + Duration::from_secs(5);
                while child.try_wait().expect("root status").is_none() {
                    assert!(Instant::now() < until, "root did not exit");
                    thread::sleep(POLL);
                }
            }
            assert!(
                process_exists(grandchild),
                "grandchild exited before job close"
            );
            drop(registry_clone);
            let started = Instant::now();
            child.drop_wrapper_without_termination();
            assert!(
                started.elapsed() < Duration::from_secs(1),
                "wrapper drop blocked"
            );
            // Removing .wrap(KillOnDrop) makes this fail: JobObject then sets
            // kill_on_close=false, and no JobTree::terminate ran. Tokio's root
            // kill-on-drop cannot kill a detached grandchild; in the success
            // case the root has already exited and been reaped anyway.
            assert_dead(grandchild);
        }
    }

    /// The code page of the console a plain child shares with this test (its own when the test
    /// has none).
    fn shared_code_page() -> String {
        let out = Command::new("cmd")
            .args(["/C", "chcp"])
            .output()
            .expect("chcp");
        String::from_utf8_lossy(&out.stdout)
            .chars()
            .filter(char::is_ascii_digit)
            .collect()
    }

    #[test]
    fn a_hidden_child_has_its_own_console_and_stays_in_the_job() {
        let before = shared_code_page();
        let other = if before == "437" { "850" } else { "437" };
        let mut command = Command::new("cmd");
        command.args(["/C", &format!("chcp {other} >nul")]);
        let mut child = spawn_hidden(command).expect("hidden spawn");
        child.wait().expect("exited");
        // Without CREATE_NO_WINDOW the child shares this console and changes its code page.
        assert_eq!(shared_code_page(), before);

        let tree = Tree::new();
        let mut command = Command::new("cmd");
        command.args(tree.command("detach"));
        let child = spawn_hidden(command).expect("hidden spawn");
        let grandchild = tree.read_marker().parse().expect("grandchild PID");
        drop(child);
        assert_dead(grandchild);
    }

    #[test]
    fn termination_never_blocks_on_a_held_child_lock() {
        let mut command = Command::new("cmd");
        command.args(["/C", "ping -n 60 127.0.0.1 >nul"]);
        let child = spawn(command).expect("job spawn");
        let job = child.job();
        let guard = lock_until(&job.child, Instant::now()).expect("child lock");
        let started = Instant::now();
        assert_eq!(
            job.terminate().expect_err("busy lock").kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(guard);
        job.terminate().expect("terminate after lock release");
        assert_dead(child.id());
    }
}
