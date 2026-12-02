//! Logging setup (tracing).
//!
//! Filtering precedence (highest first):
//!   1. `WSMP_LOG` env var (e.g. `WSMP_LOG=wsmp=debug,warn`)
//!   2. `RUST_LOG` env var
//!   3. `-v` / `-vv` / `--quiet` flags
//!
//! Logs go to **stderr** so they never corrupt machine-readable stdout (e.g.
//! `--json` output piped into `jq`). `wsmp run --log-file` also writes them
//! to a file ([`RollingFile`]), for a service manager that keeps no log of
//! its own (Windows Task Scheduler).

use std::fs::{File, OpenOptions};
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tracing_subscriber::EnvFilter;
use tracing_subscriber::Layer;
use tracing_subscriber::filter::{FilterExt, LevelFilter, Targets};
use tracing_subscriber::fmt::writer::{BoxMakeWriter, MakeWriterExt};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

use crate::app::cli::LogFormat;

/// HTTP and WebSocket client crates whose debug/trace output prints request
/// headers (the relay credential, engine API keys) or message bodies (relay
/// frames: model requests, completions, transcripts). Their `log` records
/// reach this subscriber through `tracing-log`. `-vv` and a broad
/// `RUST_LOG`/`WSMP_LOG=trace` cap them at INFO; a filter that names one of
/// them explicitly (e.g. `WSMP_LOG=tungstenite=trace`) is taken as a
/// deliberate choice and lifts that crate's cap.
const QUIET_CRATES: &[&str] = &[
    "tungstenite",
    "ureq",
    "ureq_proto",
    "reqwest",
    "hyper",
    "hyper_util",
];

/// Where startup sends logs. Keeping the OS decision pure lets Linux tests
/// cover launchd behavior without impersonating a service manager.
#[derive(Debug, PartialEq, Eq)]
pub struct LogOutput {
    file: Option<PathBuf>,
    stderr: bool,
    crash_dir: Option<PathBuf>,
}

pub fn select_output(
    os: &str,
    run: bool,
    managed: bool,
    explicit: Option<&Path>,
    home: Option<&Path>,
) -> LogOutput {
    if run && let Some(file) = explicit {
        return LogOutput {
            file: Some(file.to_path_buf()),
            stderr: true,
            crash_dir: None,
        };
    }
    if run
        && managed
        && os == "macos"
        && let Some(home) = home
    {
        let dir = home.join("Library/Logs/ws-model-proxy");
        return LogOutput {
            file: Some(dir.join("relay.log")),
            stderr: false,
            crash_dir: Some(dir),
        };
    }
    LogOutput {
        file: None,
        stderr: true,
        crash_dir: None,
    }
}

impl LogOutput {
    /// Initialize tracing, returning whether fatal errors also need a log event.
    /// An unavailable file always falls back to stderr.
    pub fn init(&self, format: LogFormat, verbose: u8, quiet: bool) -> bool {
        let file_logging =
            init_with_output(format, verbose, quiet, self.file.as_deref(), self.stderr);
        if let Some(dir) = &self.crash_dir {
            for warning in rotate_crash_logs(dir) {
                tracing::warn!("{warning}");
            }
        }
        file_logging
    }
}

/// Initialize tracing with the explicit file mirrored to stderr.
pub fn init(format: LogFormat, verbose: u8, quiet: bool, log_file: Option<&Path>) {
    init_with_output(format, verbose, quiet, log_file, true);
}

fn init_with_output(
    format: LogFormat,
    verbose: u8,
    quiet: bool,
    log_file: Option<&Path>,
    mirror_stderr: bool,
) -> bool {
    let (filter, user_filter) = match env_filter("WSMP_LOG").or_else(|| env_filter("RUST_LOG")) {
        Some((filter, text)) => (filter, Some(text)),
        None => (EnvFilter::new(default_directive(verbose, quiet)), None),
    };
    // Both must enable an event, so the cap only ever lowers verbosity.
    let filter = filter.and(quiet_dependencies(user_filter.as_deref()));

    // stdout stays reserved for command output.
    let stderr = std::io::stderr.with_max_level(tracing::Level::TRACE);
    let file = log_file.and_then(|path| match RollingFile::open(path) {
        Ok(file) => Some(file),
        Err(error) => {
            let _ = writeln!(
                std::io::stderr().lock(),
                "warning: could not open relay log `{}`: {error}; logging to stderr",
                path.display()
            );
            None
        }
    });
    // No colour codes in a file.
    let ansi =
        file.is_none() && std::io::stderr().is_terminal() && std::env::var_os("NO_COLOR").is_none();
    let file_logging = file.is_some();
    let writer = output_writer(file, mirror_stderr, BoxMakeWriter::new(stderr));

    match format {
        LogFormat::Text => tracing_subscriber::registry()
            .with(
                tracing_subscriber::fmt::layer()
                    .with_writer(writer)
                    .with_ansi(ansi)
                    .with_target(false)
                    .with_filter(filter),
            )
            .init(),
        LogFormat::Json => tracing_subscriber::registry()
            .with(
                tracing_subscriber::fmt::layer()
                    .json()
                    .with_writer(writer)
                    .with_ansi(ansi)
                    .with_filter(filter),
            )
            .init(),
    }
    file_logging
}

fn output_writer(
    file: Option<RollingFile>,
    mirror_stderr: bool,
    stderr: BoxMakeWriter,
) -> BoxMakeWriter {
    match file {
        Some(file) if mirror_stderr => BoxMakeWriter::new(stderr.and(Mutex::new(file))),
        Some(file) => BoxMakeWriter::new(Mutex::new(file)),
        None => stderr,
    }
}

/// launchd's stderr/stdout paths now hold crash output only. Bound old
/// output at startup; POSIX rename replaces the previous `.1` atomically.
fn rotate_crash_logs(dir: &Path) -> Vec<String> {
    let mut warnings = Vec::new();
    for name in ["relay.err.log", "relay.out.log"] {
        let path = dir.join(name);
        let result = match std::fs::metadata(&path) {
            Ok(meta) if meta.len() > LOG_FILE_MAX_BYTES => {
                std::fs::rename(&path, dir.join(format!("{name}.1")))
            }
            Ok(_) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = result {
            warnings.push(format!(
                "could not rotate launchd crash log `{}`: {error}",
                path.display()
            ));
        }
    }
    warnings
}

/// The relay's rotating file plus launchd crash output (including empty files when following).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn macos_service_log_files(dir: &Path, follow: bool) -> Vec<PathBuf> {
    ["relay.log", "relay.err.log", "relay.out.log"]
        .iter()
        .map(|name| dir.join(name))
        .filter(|path| {
            std::fs::metadata(path).is_ok_and(|meta| {
                meta.is_file()
                    && (follow
                        || path.file_name().is_some_and(|name| name == "relay.log")
                        || meta.len() > 0)
            })
        })
        .collect()
}

/// Size of `relay.log` before it rolls over.
const LOG_FILE_MAX_BYTES: u64 = 10 * 1024 * 1024;
/// How many rolled-over files (`.1` newest … `.4` oldest) are kept.
const LOG_FILE_KEEP: usize = 4;

/// An append-only log file that rolls over by size: `x.log` becomes
/// `x.log.1`, which becomes `x.log.2`, and so on; the oldest is dropped.
/// A reader holding the file open (`wsmp service logs --follow`) does not
/// block the rename: std opens files with `FILE_SHARE_DELETE` on Windows.
pub struct RollingFile {
    path: PathBuf,
    file: File,
    size: u64,
    max_bytes: u64,
    keep: usize,
}

impl RollingFile {
    pub fn open(path: &Path) -> std::io::Result<Self> {
        Self::with_limits(path, LOG_FILE_MAX_BYTES, LOG_FILE_KEEP)
    }

    fn with_limits(path: &Path, max_bytes: u64, keep: usize) -> std::io::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        let size = file.metadata()?.len();
        Ok(Self {
            path: path.to_path_buf(),
            file,
            size,
            max_bytes,
            keep,
        })
    }

    fn rolled(&self, index: usize) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(format!(".{index}"));
        PathBuf::from(name)
    }

    fn roll_over(&mut self) -> std::io::Result<()> {
        let _ = std::fs::remove_file(self.rolled(self.keep));
        for index in (1..self.keep).rev() {
            let from = self.rolled(index);
            if from.exists() {
                std::fs::rename(&from, self.rolled(index + 1))?;
            }
        }
        std::fs::rename(&self.path, self.rolled(1))?;
        self.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        self.size = 0;
        Ok(())
    }
}

impl Write for RollingFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.size > 0 && self.size.saturating_add(buf.len() as u64) > self.max_bytes {
            // A failed rename keeps appending to the current file; the next
            // attempt comes after another `max_bytes`.
            if self.roll_over().is_err() {
                self.size = 0;
            }
        }
        let written = self.file.write(buf)?;
        self.size = self.size.saturating_add(written as u64);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// INFO for every `QUIET_CRATES` entry the user's filter does not name.
fn quiet_dependencies(user_filter: Option<&str>) -> Targets {
    QUIET_CRATES.iter().fold(
        Targets::new().with_default(LevelFilter::TRACE),
        |targets, name| {
            let named = user_filter.is_some_and(|filter| names_target(filter, name));
            // An explicit TRACE entry also keeps a shorter prefix (`hyper`)
            // from capping a named longer one (`hyper_util`).
            let level = if named {
                LevelFilter::TRACE
            } else {
                LevelFilter::INFO
            };
            targets.with_target(*name, level)
        },
    )
}

/// Whether an `EnvFilter` directive string names `crate_name` (or a module
/// in it) as a target.
fn names_target(filter: &str, crate_name: &str) -> bool {
    filter.split(',').any(|directive| {
        let target = directive.split(['[', '=']).next().unwrap_or("").trim();
        target == crate_name
            || target
                .strip_prefix(crate_name)
                .is_some_and(|rest| rest.starts_with("::"))
    })
}

/// The filter in env var `name` and its text, or `None` (with a warning when
/// it is set but unusable).
fn env_filter(name: &str) -> Option<(EnvFilter, String)> {
    let text = match std::env::var(name) {
        Ok(text) => text,
        Err(std::env::VarError::NotPresent) => return None,
        Err(err) => {
            warn_invalid(name, &err);
            return None;
        }
    };
    match EnvFilter::try_new(&text) {
        Ok(filter) => Some((filter, text)),
        Err(err) => {
            warn_invalid(name, &err);
            None
        }
    }
}

fn warn_invalid(name: &str, err: &dyn std::fmt::Display) {
    let _ = writeln!(
        std::io::stderr().lock(),
        "warning: ignoring invalid `{name}` filter: {err}"
    );
}

/// Map the verbosity flags to an `EnvFilter` directive when no env var is set.
fn default_directive(verbose: u8, quiet: bool) -> String {
    if quiet {
        return "error".to_string();
    }
    match verbose {
        0 => "info",
        1 => "debug",
        _ => "trace",
    }
    .to_string()
}

// Keep an INFO-enabled dispatch alive for the entire test process. Otherwise a
// bare registry test can cache Never for a callsite while another thread uses a
// scoped capture subscriber. Only capture tests serialize; PTY/worker tests do not.
#[cfg(test)]
pub(crate) fn init_test_subscriber() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        tracing::subscriber::set_global_default(
            tracing_subscriber::fmt()
                .with_writer(std::io::sink)
                .with_max_level(tracing::Level::INFO)
                .finish(),
        )
        .expect("test subscriber");
    });
}

#[cfg(test)]
pub(crate) fn test_capture_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    init_test_subscriber();
    guard
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing::Level;

    #[test]
    fn automatic_file_logging_omits_stderr_and_open_failure_uses_stderr() {
        use std::sync::Arc;
        use tracing_subscriber::fmt::MakeWriter;
        #[derive(Clone)]
        struct Capture(Arc<Mutex<Vec<u8>>>);
        impl Write for Capture {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().expect("capture").extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let dir = tempfile::tempdir().expect("dir");
        for (mirror, fail) in [(false, false), (true, false), (false, true)] {
            let captured = Arc::new(Mutex::new(vec![]));
            let capture = Capture(captured.clone());
            let path = if fail {
                dir.path().to_path_buf()
            } else {
                dir.path().join(if mirror {
                    "explicit.log"
                } else {
                    "automatic.log"
                })
            };
            let file = RollingFile::open(&path).ok();
            assert_eq!(file.is_none(), fail);
            let writer = output_writer(file, mirror, BoxMakeWriter::new(move || capture.clone()));
            writer
                .make_writer()
                .write_all(b"fatal error\n")
                .expect("write");
            assert_eq!(
                !captured.lock().expect("captured").is_empty(),
                mirror || fail
            );
            if !fail {
                assert_eq!(
                    std::fs::read_to_string(&path).expect("log"),
                    "fatal error\n"
                );
            }
        }
    }

    #[test]
    fn service_log_selection_is_specific_to_macos_run_without_an_explicit_file() {
        let home = Path::new("/home/test");
        let selected = select_output("macos", true, true, None, Some(home));
        assert_eq!(
            selected.file,
            Some(home.join("Library/Logs/ws-model-proxy/relay.log"))
        );
        assert!(!selected.stderr);
        assert!(selected.crash_dir.is_some());
        for (os, run, managed) in [
            ("linux", true, true),
            ("windows", true, true),
            ("macos", false, true),
            ("macos", true, false),
        ] {
            let output = select_output(os, run, managed, None, Some(home));
            assert_eq!(output.file, None);
            assert!(output.stderr);
        }
        let explicit = select_output(
            "macos",
            true,
            true,
            Some(Path::new("custom.log")),
            Some(home),
        );
        assert_eq!(explicit.file, Some(PathBuf::from("custom.log")));
        assert!(explicit.stderr);
        assert!(select_output("macos", true, true, None, None).stderr);
    }

    #[test]
    fn crash_logs_rotate_only_above_ten_mib_and_replace_the_previous_copy() {
        let dir = tempfile::tempdir().expect("dir");
        let err = dir.path().join("relay.err.log");
        let out = dir.path().join("relay.out.log");
        File::create(&err)
            .expect("err")
            .set_len(LOG_FILE_MAX_BYTES + 1)
            .expect("size");
        File::create(&out)
            .expect("out")
            .set_len(LOG_FILE_MAX_BYTES)
            .expect("size");
        std::fs::write(dir.path().join("relay.err.log.1"), "previous").expect("old");
        assert!(rotate_crash_logs(dir.path()).is_empty());
        assert!(!err.exists());
        assert_eq!(
            std::fs::metadata(dir.path().join("relay.err.log.1"))
                .expect("rolled")
                .len(),
            LOG_FILE_MAX_BYTES + 1
        );
        assert!(out.exists());
        // A rename error warns and leaves the crash log intact.
        std::fs::remove_file(dir.path().join("relay.err.log.1")).expect("remove");
        std::fs::create_dir(dir.path().join("relay.err.log.1")).expect("directory");
        File::create(&err)
            .expect("err")
            .set_len(LOG_FILE_MAX_BYTES + 1)
            .expect("size");
        assert_eq!(rotate_crash_logs(dir.path()).len(), 1);
        assert!(err.exists());
    }

    #[test]
    fn macos_log_tail_files_include_only_nonempty_supplemental_output() {
        let dir = tempfile::tempdir().expect("dir");
        assert!(macos_service_log_files(dir.path(), false).is_empty());
        std::fs::write(dir.path().join("relay.log"), "").expect("relay");
        std::fs::write(dir.path().join("relay.err.log"), "crash").expect("err");
        std::fs::write(dir.path().join("relay.out.log"), "").expect("out");
        assert_eq!(
            macos_service_log_files(dir.path(), false),
            [
                dir.path().join("relay.log"),
                dir.path().join("relay.err.log")
            ]
        );
    }

    #[test]
    fn macos_log_follow_includes_empty_crash_files_that_later_receive_output() {
        use std::io::Read;
        let dir = tempfile::tempdir().expect("dir");
        for name in ["relay.log", "relay.err.log", "relay.out.log"] {
            File::create(dir.path().join(name)).expect("empty log");
        }
        let files = macos_service_log_files(dir.path(), true);
        assert_eq!(files.len(), 3);
        for path in &files[1..] {
            let mut reader = File::open(path).expect("follow crash file");
            let mut output = String::new();
            reader.read_to_string(&mut output).expect("initial read");
            assert!(output.is_empty());
            OpenOptions::new()
                .append(true)
                .open(path)
                .expect("crash file")
                .write_all(b"panic diagnostic\n")
                .expect("crash output");
            reader.read_to_string(&mut output).expect("follow read");
            assert_eq!(output, "panic diagnostic\n");
        }
    }

    #[test]
    fn the_log_file_rolls_over_by_size_and_keeps_the_newest() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("logs").join("relay.log");
        let mut log = RollingFile::with_limits(&path, 10, 2).expect("open");
        for line in ["aaaaaaaa\n", "bbbbbbbb\n", "cccccccc\n", "dddddddd\n"] {
            log.write_all(line.as_bytes()).expect("write");
        }
        let read = |path: &Path| std::fs::read_to_string(path).expect("read");
        assert_eq!(read(&path), "dddddddd\n");
        assert_eq!(read(&log.rolled(1)), "cccccccc\n");
        assert_eq!(read(&log.rolled(2)), "bbbbbbbb\n");
        assert!(!log.rolled(3).exists(), "only `keep` old files");
        // Reopening appends, and counts what is already there.
        drop(log);
        let mut log = RollingFile::with_limits(&path, 10, 2).expect("reopen");
        log.write_all(b"e").expect("write");
        assert_eq!(read(&path), "dddddddd\ne", "exactly at the limit: no roll");
        log.write_all(b"ffff\n").expect("write");
        assert_eq!(read(&path), "ffff\n");
    }

    #[test]
    fn a_reader_holding_the_log_open_does_not_stop_the_roll_over() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("relay.log");
        let mut log = RollingFile::with_limits(&path, 10, 2).expect("open");
        log.write_all(b"first...\n").expect("write");
        let held = File::open(&path).expect("reader");
        log.write_all(b"second..\n").expect("write");
        assert_eq!(
            std::fs::read_to_string(log.rolled(1)).expect("rolled"),
            "first...\n"
        );
        drop(held);
    }

    #[test]
    fn names_target_matches_whole_crate_names_and_their_modules() {
        assert!(names_target("tungstenite=trace", "tungstenite"));
        assert!(names_target(
            "warn, tungstenite::protocol=debug",
            "tungstenite"
        ));
        assert!(names_target("tungstenite", "tungstenite"));
        assert!(names_target("hyper[conn]=trace", "hyper"));
        assert!(!names_target("trace", "tungstenite"));
        assert!(!names_target("wsmp=trace,debug", "tungstenite"));
        assert!(!names_target("tokio_tungstenite=trace", "tungstenite"));
        assert!(!names_target("hyper_util=trace", "hyper"));
    }

    #[test]
    fn broad_filters_cap_http_and_websocket_clients_at_info() {
        for user in [None, Some("trace"), Some("wsmp=trace,trace")] {
            let targets = quiet_dependencies(user);
            for target in [
                "tungstenite::handshake::client",
                "ureq_proto::client",
                "reqwest::connect",
                "hyper_util::client",
            ] {
                assert!(
                    targets.would_enable(target, &Level::INFO),
                    "{user:?} {target}"
                );
                assert!(
                    !targets.would_enable(target, &Level::DEBUG),
                    "{user:?} {target}"
                );
            }
            assert!(targets.would_enable("wsmp::relay::daemon", &Level::TRACE));
        }
    }

    #[test]
    fn an_explicitly_named_client_crate_is_not_capped() {
        let targets = quiet_dependencies(Some("trace,tungstenite=trace,hyper_util=trace"));
        assert!(targets.would_enable("tungstenite::protocol", &Level::TRACE));
        assert!(targets.would_enable("hyper_util::client", &Level::TRACE));
        assert!(!targets.would_enable("hyper::proto", &Level::DEBUG));
        assert!(!targets.would_enable("ureq::run", &Level::DEBUG));
    }
}
