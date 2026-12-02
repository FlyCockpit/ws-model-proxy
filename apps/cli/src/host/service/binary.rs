//! Identify the program a service runs, without executing that program.
use std::path::Path;

#[derive(Debug)]
pub struct BinaryCheck {
    pub installed: bool,
    pub binary: Option<String>,
    pub problem: Option<String>,
}

impl BinaryCheck {
    fn new(installed: bool, binary: Option<String>) -> Self {
        let problem = if !installed {
            None
        } else {
            match binary.as_deref() {
                None => Some("the service binary is unknown (could not read its program); check the service definition or run `wsmp service install`".into()),
                Some(binary) if !executable(Path::new(binary)) => Some(format!("the service binary `{binary}` is missing (or not executable); put it back or run `wsmp service install`")),
                Some(_) => None,
            }
        };
        Self {
            installed,
            binary,
            problem,
        }
    }
}

fn executable(path: &Path) -> bool {
    if !std::fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    #[cfg(unix)]
    {
        nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_ok()
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Opening with GENERIC_EXECUTE asks the filesystem to check this
        // user's execute access, including ACLs; it never runs the file.
        const GENERIC_EXECUTE: u32 = 0x2000_0000;
        std::fs::OpenOptions::new()
            .access_mode(GENERIC_EXECUTE)
            .open(path)
            .is_ok()
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// systemctl show reports its effective ExecStart, including all drop-ins.
#[cfg(any(target_os = "linux", test))]
fn systemd_program(text: &str) -> Option<String> {
    let exec = text
        .lines()
        .find_map(|line| line.strip_prefix("ExecStart="))?;
    let path = exec.strip_prefix("{ path=")?.split_once(" ; argv[]=")?.0;
    // Unknown encodings are never taken as a missing path.
    let path = unescape_systemd(path)?;
    path.starts_with('/').then_some(path)
}

#[cfg(any(target_os = "linux", test))]
fn unescape_systemd(text: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            let mut buf = [0; 4];
            bytes.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
            continue;
        }
        match chars.next()? {
            '\\' => bytes.push(b'\\'),
            '"' => bytes.push(b'"'),
            's' => bytes.push(b' '),
            'x' => {
                let high = chars.next()?.to_digit(16)?;
                let low = chars.next()?.to_digit(16)?;
                bytes.push((high * 16 + low) as u8);
            }
            _ => return None,
        }
    }
    String::from_utf8(bytes).ok()
}

/// Only the generated wrapper grammar is accepted; shell code is never run.
#[cfg(any(target_os = "macos", test))]
fn wrapper_program(text: &str) -> Option<String> {
    let line = text.lines().find(|line| line.starts_with("exec "))?;
    let encoded = line.strip_prefix("exec '")?.strip_suffix("' run")?;
    let program = encoded.replace("'\"'\"'", "'");
    if super::text::shell_single_quote(&program) != encoded || !program.starts_with('/') {
        return None;
    }
    Some(program)
}

#[cfg(any(windows, test))]
fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Reverse quote_arg's Windows grammar, including doubled trailing slashes.
#[cfg(any(windows, test))]
fn windows_words(text: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut chars = text.chars().peekable();
    while chars.peek().is_some() {
        while chars.peek().is_some_and(|ch| ch.is_whitespace()) {
            chars.next();
        }
        if chars.peek().is_none() {
            break;
        }
        let mut word = String::new();
        let mut quoted = false;
        while let Some(&ch) = chars.peek() {
            if ch.is_whitespace() && !quoted {
                break;
            }
            if ch == '\\' {
                let mut slashes = 0;
                while chars.peek() == Some(&'\\') {
                    slashes += 1;
                    chars.next();
                }
                if chars.peek() == Some(&'"') {
                    word.push_str(&"\\".repeat(slashes / 2));
                    chars.next();
                    if slashes % 2 == 0 {
                        quoted = !quoted;
                    } else {
                        word.push('"');
                    }
                } else {
                    word.push_str(&"\\".repeat(slashes));
                }
            } else {
                chars.next();
                if ch == '"' {
                    quoted = !quoted;
                } else {
                    word.push(ch);
                }
            }
        }
        if quoted {
            return None;
        }
        words.push(word);
    }
    Some(words)
}

#[cfg(any(windows, test))]
fn task_program(xml: &str) -> Option<String> {
    let (_, rest) = xml.split_once("<Arguments>")?;
    let (args, _) = rest.split_once("</Arguments>")?;
    let words = windows_words(&xml_unescape(args))?;
    if words.first()?.as_str() != "--headless" || words.get(2)?.as_str() != "run" {
        return None;
    }
    words.get(1).filter(|word| !word.is_empty()).cloned()
}

#[cfg(target_os = "linux")]
pub fn inspect() -> BinaryCheck {
    let local = super::installed();
    let args = [
        "--user",
        "show",
        super::LINUX_UNIT,
        "-p",
        "ExecStart",
        "-p",
        "LoadState",
    ]
    .map(str::to_string);
    let text = crate::process::bounded_run::management::run_bounded_split(
        "systemctl",
        &args,
        &super::user_bus_env(),
        std::time::Duration::from_secs(15),
    )
    .ok()
    .map(|(_, out, _)| out);
    let loaded = text
        .as_deref()
        .is_some_and(|text| text.lines().any(|line| line == "LoadState=loaded"));
    BinaryCheck::new(local || loaded, text.as_deref().and_then(systemd_program))
}

#[cfg(target_os = "macos")]
pub fn inspect() -> BinaryCheck {
    let program = super::macos_wrapper_path()
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .as_deref()
        .and_then(wrapper_program);
    // launchd keeps loaded definitions even when their plist has gone.
    let installed = super::installed()
        || super::launchd::launchd_domain().is_ok_and(|domain| {
            super::launchd::agent_output(
                &mut super::launchd::SystemLaunchctl,
                &format!("{domain}/{}", super::MACOS_LABEL),
                std::time::Instant::now() + std::time::Duration::from_secs(15),
            )
            .is_ok_and(|job| job.is_some())
        });
    BinaryCheck::new(installed, program)
}

#[cfg(windows)]
pub fn inspect() -> BinaryCheck {
    use super::task_names::Tasks;
    let tasks = super::task_scheduler::SystemTasks;
    let name = super::task_scheduler::windows_task_name().ok();
    let registered = name.as_deref().and_then(|name| tasks.definition(name));
    // Prefer the definition actually registered; use the kept definition only
    // when Task Scheduler cannot export it.
    let xml = registered.or_else(|| {
        let bytes = std::fs::read(super::service_file().ok()?).ok()?;
        if bytes.starts_with(&[0xff, 0xfe]) {
            if bytes.len() % 2 != 0 {
                return None;
            }
            String::from_utf16(
                &bytes[2..]
                    .chunks_exact(2)
                    .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                    .collect::<Vec<_>>(),
            )
            .ok()
        } else {
            String::from_utf8(bytes).ok()
        }
    });
    let present = name
        .as_deref()
        .is_some_and(|name| matches!(tasks.exists(name), Ok(super::task_names::Presence::Present)));
    BinaryCheck::new(
        super::installed() || present,
        xml.as_deref().and_then(task_program),
    )
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn inspect() -> BinaryCheck {
    BinaryCheck::new(false, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn systemd_reads_effective_program_and_refuses_unknown_syntax() {
        assert_eq!(
            systemd_program(
                "ExecStart={ path=/opt/a b/wsmp ; argv[]=/opt/a b/wsmp run ; ignore_errors=no ; }\n"
            )
            .as_deref(),
            Some("/opt/a b/wsmp")
        );
        assert_eq!(
            systemd_program(r"ExecStart={ path=/opt/a\x20b/wsmp ; argv[]=ignored ; }").as_deref(),
            Some("/opt/a b/wsmp")
        );
        assert!(systemd_program("ExecStart=garbage").is_none());
        assert!(systemd_program(r"ExecStart={ path=/a\unknown ; argv[]=x ; }").is_none());
    }
    #[test]
    fn macos_wrapper_roundtrips_quotes_spaces_and_shell_characters() {
        for path in ["/opt/wsmp", "/a b/it's $HOME `x` & <é>/wsmp"] {
            let wrapper =
                super::super::text::render_macos_service_wrapper(path, &[]).expect("wrapper");
            assert_eq!(wrapper_program(&wrapper).as_deref(), Some(path));
        }
        assert!(wrapper_program("exec '$HOME/wsmp' run").is_none());
        assert!(wrapper_program("exec '/tmp/a'$(x)'b' run").is_none());
    }
    #[test]
    fn windows_task_roundtrips_command_quotes_and_xml_entities() {
        for path in [
            r"C:\wsmp.exe",
            "C:\\Program Files\\a & <b> 'é' \\\"x\\wsmp.exe",
            "C:\\a b\\",
        ] {
            let args = super::super::windows_task::arguments(path, "c", "s", "l");
            let xml = super::super::windows_task::render_xml("S-1-5-21-1", &args, "C:\\");
            assert_eq!(task_program(&xml).as_deref(), Some(path));
        }
        assert!(task_program("<Arguments>--headless \"unterminated run</Arguments>").is_none());
        assert!(task_program("<Arguments>something else</Arguments>").is_none());
    }
    #[test]
    fn unknown_binary_is_distinct_from_missing_and_non_executable() {
        let unknown = BinaryCheck::new(true, None);
        assert!(unknown.problem.expect("unknown").contains("unknown"));
        let dir = tempfile::tempdir().expect("dir");
        for path in [dir.path().join("missing"), dir.path().to_path_buf()] {
            let check = BinaryCheck::new(true, Some(path.to_string_lossy().into_owned()));
            assert!(
                check
                    .problem
                    .expect("bad binary")
                    .contains("missing (or not executable)")
            );
        }
        assert!(BinaryCheck::new(false, None).problem.is_none());
    }
    #[cfg(unix)]
    #[test]
    fn binary_must_be_executable_by_this_user_and_links_are_followed() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("wsmp");
        std::fs::write(&path, "fake executable").expect("write");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).expect("mode");
        assert!(!executable(&path));
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).expect("mode");
        assert!(executable(&path));
        let link = dir.path().join("stable");
        symlink(&path, &link).expect("link");
        assert!(executable(&link));
        std::fs::remove_file(&path).expect("remove");
        assert!(!executable(&link));
    }
}
