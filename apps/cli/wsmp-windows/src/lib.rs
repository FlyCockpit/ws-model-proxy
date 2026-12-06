//! The Windows FFI that the `wsmp` CLI needs and std cannot express safely.
//!
//! The `wsmp` crate forbids `unsafe`. The few Win32 calls it cannot avoid
//! live here instead, each behind a safe function:
//!
//! - the relay's local control pipe: an owner-only security descriptor, the
//!   connected client's process id and user, and the pipe's owner as a
//!   client sees it;
//! - the relay job: a job object the relay joins so that it can tell whether
//!   a process descends from it;
//! - browser terminals: a pseudoconsole (ConPTY) and a program started on it;
//! - child process trees: an anonymous kill-on-close job with no I/O completion
//!   port and thread resumption after suspended assignment;
//! - runtime hosts: the kill-on-close job a host holds its runtime in, and
//!   Ctrl+Break to the runtime's console process group;
//! - the read-only node file tools: a file's identity and final path from its
//!   handle, and whether the process is elevated;
//! - hardware and telemetry: the machine's physical memory, total and
//!   available.
//!
//! On other platforms the crate is empty.

#[cfg(windows)]
mod child_job;
#[cfg(windows)]
mod conpty;
#[cfg(windows)]
pub mod console;
#[cfg(windows)]
mod file_info;
#[cfg(windows)]
mod host_job;
#[cfg(windows)]
mod imp;
#[cfg(windows)]
mod memory;

#[cfg(windows)]
pub use child_job::{ChildJob, resume_process_threads};
#[cfg(windows)]
pub use conpty::{ConPty, ConsoleChild, PseudoConsole};
#[cfg(windows)]
pub use file_info::{
    FileIdentity, file_identity, final_path, move_no_replace, process_is_elevated,
};
#[cfg(windows)]
pub use host_job::{HOST_JOB_SLOTS, HostJob, in_host_job, send_ctrl_break};
#[cfg(windows)]
pub use memory::{MemoryStatus, memory_status, uptime_ms};

#[cfg(windows)]
pub use imp::{
    RelayJob, create_control_pipe, current_user_sid, pipe_client_is_current_user, pipe_client_pid,
    pipe_owner_is_current_user,
};
