//! An anonymous Windows Job Object for a spawned child tree, without an I/O
//! completion port.
//!
//! `process_wrap::tokio::JobObject` associates a completion port and makes
//! `try_wait()` return `Ok(None)` until every descendant in the job exits.
//! Here, root exit must be observed immediately while descendants remain owned
//! by the job, and long-lived sessions (browser terminals) must not accumulate
//! undrained job notifications in the kernel.
//!
//! As in the rest of the crate, each `unsafe` block is one Win32 call.

use std::io;
use std::os::windows::io::{AsHandle, BorrowedHandle, OwnedHandle};
use std::ptr::null;

use windows_sys::Win32::Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    GetProcessId, GetProcessIdOfThread, OpenThread, ResumeThread, THREAD_QUERY_LIMITED_INFORMATION,
    THREAD_SUSPEND_RESUME,
};

use crate::host_job::set_kill_on_close;
use crate::imp::{check, owned, raw};

/// An anonymous job object holding a spawned child process and everything it
/// starts, with no I/O completion port attached.
///
/// When created with `kill_on_close`, closing the last handle terminates every
/// process still in the job without waiting.
#[derive(Debug)]
pub struct ChildJob {
    job: OwnedHandle,
}

impl ChildJob {
    /// Creates an anonymous job object, optionally sets
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and assigns `process` to it.
    pub fn create_and_assign(process: BorrowedHandle<'_>, kill_on_close: bool) -> io::Result<Self> {
        // SAFETY: null attributes give default security and an anonymous job.
        let job = owned(unsafe { CreateJobObjectW(null(), null()) })?;
        if kill_on_close {
            set_kill_on_close(&job)?;
        }
        // SAFETY: valid job handle (all access, as its creator) and valid
        // borrowed process handle.
        check(unsafe { AssignProcessToJobObject(raw(job.as_handle()), raw(process)) })?;
        Ok(Self { job })
    }

    /// Terminates every process in the job with `exit_code` without waiting.
    pub fn terminate(&self, exit_code: u32) -> io::Result<()> {
        // SAFETY: a valid job handle with all access.
        check(unsafe { TerminateJobObject(raw(self.job.as_handle()), exit_code) })
    }
}

/// Resumes the suspended thread(s) of `process` after job assignment.
///
/// Succeeds only if at least one thread of `process` transitioned from suspend
/// count 1 to 0 (actually started running).
pub fn resume_process_threads(process: BorrowedHandle<'_>) -> io::Result<()> {
    // SAFETY: valid borrowed process handle.
    let pid = unsafe { GetProcessId(raw(process)) };
    if pid == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: plain thread snapshot across the system; returns
    // `INVALID_HANDLE_VALUE` on failure.
    let snapshot_raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot_raw == INVALID_HANDLE_VALUE || snapshot_raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let snapshot = owned(snapshot_raw)?;
    // SAFETY: an all-zero `THREADENTRY32` is valid once `dwSize` is set.
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = u32::try_from(size_of::<THREADENTRY32>())
        .map_err(|_| io::Error::other("THREADENTRY32 size does not fit"))?;
    // SAFETY: valid snapshot handle and initialized `entry` with `dwSize` set.
    check(unsafe { Thread32First(raw(snapshot.as_handle()), &mut entry) })?;
    let mut resumed = false;
    loop {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: plain open by thread id; null on failure checked by `owned`.
            let thread = owned(unsafe {
                OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                    0,
                    entry.th32ThreadID,
                )
            })?;
            // Re-verify ownership on the open thread handle before resuming:
            // the caller holds `process` open so `pid` cannot be recycled, while
            // `th32ThreadID` from the snapshot could have been reused if the
            // thread died before `OpenThread`.
            // SAFETY: valid thread handle opened with `THREAD_QUERY_LIMITED_INFORMATION`.
            let owner_pid = unsafe { GetProcessIdOfThread(raw(thread.as_handle())) };
            if owner_pid == 0 {
                return Err(io::Error::last_os_error());
            }
            if owner_pid != pid {
                return Err(io::Error::other(
                    "thread no longer belongs to the target process",
                ));
            }
            // SAFETY: valid thread handle verified to belong to `process`,
            // opened with `THREAD_SUSPEND_RESUME`.
            let previous_count = unsafe { ResumeThread(raw(thread.as_handle())) };
            if previous_count == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            // Only a count of 1 means this undid the last suspension and the
            // thread now runs.
            if previous_count == 1 {
                resumed = true;
            }
        }
        // SAFETY: valid snapshot handle and initialized `entry`.
        let next = unsafe { Thread32Next(raw(snapshot.as_handle()), &mut entry) };
        if next == 0 {
            // SAFETY: no preconditions; read immediately after failed `Thread32Next`.
            let error = unsafe { GetLastError() };
            if error == ERROR_NO_MORE_FILES {
                break;
            }
            return Err(io::Error::from_raw_os_error(
                i32::try_from(error).unwrap_or(i32::MAX),
            ));
        }
    }
    if resumed {
        Ok(())
    } else {
        Err(io::Error::other(
            "no suspended thread belonging to the child was resumed",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::io::AsHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const CREATE_SUSPENDED: u32 = 0x0000_0004;

    fn spawn_suspended_sleep() -> std::process::Child {
        Command::new("cmd")
            .args(["/C", "ping -n 60 127.0.0.1 >nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_SUSPENDED)
            .spawn()
            .expect("suspended cmd")
    }

    #[test]
    fn child_job_assigns_resumes_terminates_and_kills_on_close() {
        for explicit_terminate in [true, false] {
            let mut child = spawn_suspended_sleep();
            let job = ChildJob::create_and_assign(child.as_handle(), true).expect("assign job");
            resume_process_threads(child.as_handle()).expect("resume child");
            assert!(
                child.try_wait().expect("try_wait").is_none(),
                "child should still be running"
            );
            if explicit_terminate {
                job.terminate(1).expect("terminate job");
            } else {
                drop(job);
            }
            let until = Instant::now() + Duration::from_secs(5);
            while child.try_wait().expect("try_wait").is_none() {
                assert!(Instant::now() < until, "child survived job end");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}
