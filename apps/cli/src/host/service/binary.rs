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
pub(super) fn unescape_systemd(text: &str) -> Option<String> {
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

/// Follow ProgramArguments[0] from the installed plist, never a wrapper
/// inferred from the status caller's WSMP_STATE_DIR. Failure stays unknown.
#[cfg(any(target_os = "macos", test))]
fn plist_program(
    file: &Path,
    first_argument: impl FnOnce(&Path) -> Option<String>,
) -> Option<String> {
    let wrapper = first_argument(file)?;
    if !Path::new(&wrapper).is_absolute() {
        return None;
    }
    wrapper_program(&std::fs::read_to_string(wrapper).ok()?)
}

/// Read only the top-level program/arguments fields in launchctl's loaded
/// job dump. Each argument is an entire line, never shell-tokenized. Unknown
/// quoting, duplicate fields or a malformed block stay unknown.
#[cfg(any(target_os = "macos", test))]
pub(super) fn launchd_wrapper(text: &str) -> Option<String> {
    fn path(value: &str) -> Option<String> {
        (value.starts_with('/') && value.trim() == value && !value.chars().any(char::is_control))
            .then(|| value.to_owned())
    }
    let mut lines = text.lines();
    if !lines.next()?.trim().ends_with(" = {") {
        return None;
    }
    let mut depth = 1;
    let mut program = None;
    let mut argument = None;
    while let Some(line) = lines.next() {
        let line = line.trim_start();
        if depth == 1
            && let Some(value) = line.strip_prefix("program = ")
        {
            if program.is_some() {
                return None;
            }
            program = Some(path(value)?);
        } else if depth == 1 && line == "arguments = {" {
            if argument.is_some() {
                return None;
            }
            argument = Some(path(lines.next()?.trim_start())?);
            // The generated wrapper has exactly one ProgramArguments entry.
            if lines.next()?.trim() != "}" {
                return None;
            }
        } else if line == "}" {
            depth -= 1;
            if depth == 0 {
                if lines.any(|line| !line.trim().is_empty()) {
                    return None;
                }
                return match (program, argument) {
                    (Some(program), Some(argument)) if program != argument => None,
                    (Some(program), _) => Some(program),
                    (_, argument) => argument,
                };
            }
        } else if line.ends_with(" = {") {
            depth += 1;
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn macos_check(
    loaded: anyhow::Result<Option<String>>,
    local: bool,
    disk_program: impl FnOnce() -> Option<String>,
) -> BinaryCheck {
    // Only confirmed absence permits reading the plist, which can have
    // been rewritten since launchd loaded a different wrapper.
    let installed = local || !matches!(&loaded, Ok(None));
    let program = match loaded {
        Ok(Some(text)) => launchd_wrapper(&text)
            .and_then(|wrapper| std::fs::read_to_string(wrapper).ok())
            .and_then(|text| wrapper_program(&text)),
        Ok(None) => disk_program(),
        Err(_) => None,
    };
    BinaryCheck::new(installed, program)
}

#[cfg(any(windows, test))]
pub(super) fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Reverse quote_arg's Windows grammar, including doubled trailing slashes.
#[cfg(any(windows, test))]
pub(super) fn windows_words(text: &str) -> Option<Vec<String>> {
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
pub(super) fn task_program(xml: &str) -> Option<String> {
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
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let loaded = super::launchd::domain::loaded_job(
        &mut super::launchd::SystemLaunchctl,
        &nix::unistd::Uid::effective().as_raw().to_string(),
        super::MACOS_LABEL,
        deadline,
    )
    .map(|job| job.map(|(_, text)| text));
    macos_check(loaded, super::installed(), || {
        let file = super::service_file().ok()?;
        plist_program(&file, |file| {
            super::files::macos_plist_value(file, "ProgramArguments.0")
        })
    })
}

/// Export failures must not select a stale kept definition for uninstall.
#[cfg(any(windows, test))]
pub(super) fn registered_task_definition(
    presence: anyhow::Result<super::task_names::Presence>,
    name: &str,
    definition: impl FnOnce() -> Option<String>,
    disk: impl FnOnce() -> anyhow::Result<Option<String>>,
) -> anyhow::Result<Option<String>> {
    use super::task_names::Presence;
    match presence? {
        Presence::Absent => disk(),
        Presence::Present => definition().map(Some).ok_or_else(||
            anyhow::anyhow!("cannot export registered relay task `{name}`; check `Export-ScheduledTask -TaskName '{name}'`, then retry")),
        Presence::Unreadable => anyhow::bail!("cannot read registered relay task `{name}`; check its permissions in Task Scheduler, then retry"),
    }
}

#[cfg(windows)]
pub(super) fn kept_task_definition() -> anyhow::Result<Option<String>> {
    use anyhow::Context;
    let file = super::service_file()?;
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("reading `{}`", file.display())),
    };
    let text = if bytes.starts_with(&[0xff, 0xfe]) {
        anyhow::ensure!(
            bytes.len() % 2 == 0,
            "the kept task definition has incomplete UTF-16"
        );
        String::from_utf16(
            &bytes[2..]
                .chunks_exact(2)
                .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                .collect::<Vec<_>>(),
        )
        .context("decoding the kept task definition")?
    } else {
        String::from_utf8(bytes).context("decoding the kept task definition")?
    };
    Ok(Some(text))
}

/// A failed query/export leaves the binary unknown, even if a kept copy exists.
#[cfg(any(windows, test))]
fn windows_check(definition: anyhow::Result<Option<String>>, local: bool) -> BinaryCheck {
    let installed = local || !matches!(&definition, Ok(None));
    BinaryCheck::new(
        installed,
        definition.ok().flatten().as_deref().and_then(task_program),
    )
}

#[cfg(windows)]
pub fn inspect() -> BinaryCheck {
    use super::task_names::Tasks;
    let tasks = super::task_scheduler::SystemTasks;
    let definition = (|| {
        let name = super::task_scheduler::windows_task_name()?;
        registered_task_definition(
            tasks.exists(&name),
            &name,
            || tasks.definition(&name),
            kept_task_definition,
        )
    })();
    windows_check(definition, super::installed())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub fn inspect() -> BinaryCheck {
    BinaryCheck::new(false, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_status_uses_kept_xml_only_after_confirmed_registered_task_absence() {
        use super::super::task_names::Presence;
        let dir = tempfile::tempdir().expect("dir");
        let missing = dir.path().join("missing-binary");
        let healthy = std::env::current_exe().expect("test binary");
        let xml = |program: &Path| {
            let args = super::super::windows_task::arguments(
                program.to_str().expect("path"),
                "c",
                "s",
                "l",
            );
            super::super::windows_task::render_xml("sid", &args, "C:\\")
        };
        let registered = xml(&missing);
        let kept = xml(&healthy);
        let check = |presence, exported| {
            windows_check(
                registered_task_definition(
                    presence,
                    "relay",
                    || exported,
                    || Ok(Some(kept.clone())),
                ),
                false,
            )
        };
        let current = check(Ok(Presence::Present), Some(registered));
        assert_eq!(current.binary.as_deref(), missing.to_str());
        assert!(
            current
                .problem
                .expect("missing A")
                .contains("missing (or not executable)")
        );
        for presence in [
            Ok(Presence::Present),
            Ok(Presence::Unreadable),
            Err(anyhow::anyhow!("query failed")),
        ] {
            let unknown = check(presence, None);
            assert!(unknown.installed);
            assert!(unknown.binary.is_none());
            assert!(
                unknown
                    .problem
                    .expect("unknown, never healthy B")
                    .contains("unknown")
            );
        }
        let absent = check(Ok(Presence::Absent), None);
        assert_eq!(absent.binary.as_deref(), healthy.to_str());
        assert!(absent.problem.is_none());
        assert!(!windows_check(Ok(None), false).installed);
    }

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
    #[test]
    fn macos_status_follows_the_plists_wrapper_with_a_custom_state_directory() {
        let dir = tempfile::tempdir().expect("dir");
        let state = dir.path().join("custom state & 'é'");
        std::fs::create_dir(&state).expect("state");
        let wrapper = state.join("wsmp-service-run.sh");
        let binary = "/opt/custom wsmp/bin/wsmp";
        let body = super::super::text::render_macos_service_wrapper(binary, &[]).expect("wrapper");
        std::fs::write(&wrapper, body).expect("write");
        let plist = dir.path().join("service.plist");
        // Fake plutil returns the path stored in ProgramArguments[0]. It is
        // unrelated to the caller's default state directory and never run.
        let argument = |file: &Path| {
            assert_eq!(file, plist);
            Some(wrapper.to_str().expect("path").to_owned())
        };
        assert_eq!(plist_program(&plist, argument).as_deref(), Some(binary));
        assert!(plist_program(&plist, |_| None).is_none());
        assert!(plist_program(&plist, |_| Some("relative/wrapper".into())).is_none());
        std::fs::remove_file(&wrapper).expect("remove");
        assert!(plist_program(&plist, argument).is_none());
        std::fs::write(&wrapper, "unrecognized shell").expect("write");
        assert!(plist_program(&plist, argument).is_none());
    }
    #[test]
    fn launchd_program_parser_accepts_only_unambiguous_top_level_wrapper_paths() {
        let wrapper = "/custom state/it's $HOME `x` & é/wrapper.sh";
        for fields in [
            format!("program = {wrapper}"),
            format!("arguments = {{\n\t\t{wrapper}\n\t}}"),
            format!(
                "program = {wrapper}\n\targuments = {{\n\t\t{wrapper}\n\t}}\n\tenvironment = {{\n\t\tprogram = /wrong\n\t}}"
            ),
        ] {
            let text = format!("gui/501/com.flycockpit.wsmp = {{\n\t{fields}\n}}\n");
            assert_eq!(launchd_wrapper(&text).as_deref(), Some(wrapper));
        }
        for fields in [
            "program = relative",
            "program = \"/quoted\"",
            "program = /a\n\tprogram = /b",
            "program = /a\n\targuments = {\n\t/b\n}",
            "arguments = {\n/a\nextra\n}",
            "arguments = { /a }",
            "environment = {\nprogram = /nested\n}",
            "program = /a ",
            "program = /a\t",
        ] {
            assert_eq!(
                launchd_wrapper(&format!("job = {{\n\t{fields}\n}}")),
                None,
                "{fields}"
            );
        }
        assert!(launchd_wrapper("job = {\nprogram = /a").is_none());
        assert!(launchd_wrapper("job = {\nprogram = /a\n}\ntrailing").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn macos_status_uses_loaded_wrapper_a_when_plist_now_names_b() {
        let dir = tempfile::tempdir().expect("dir");
        let wrapper_a = dir.path().join("wrapper a.sh");
        let wrapper_b = dir.path().join("wrapper b.sh");
        let missing = dir.path().join("missing-binary");
        let healthy = std::env::current_exe().expect("test binary");
        for (wrapper, program) in [(&wrapper_a, &missing), (&wrapper_b, &healthy)] {
            std::fs::write(
                wrapper,
                super::super::text::render_macos_service_wrapper(
                    program.to_str().expect("path"),
                    &[],
                )
                .expect("wrapper"),
            )
            .expect("write");
        }
        let loaded = format!(
            "gui/501/com.flycockpit.wsmp = {{\n\tprogram = {}\n\targuments = {{\n\t\t{}\n\t}}\n}}",
            wrapper_a.display(),
            wrapper_a.display()
        );
        let check = macos_check(Ok(Some(loaded.clone())), true, || {
            panic!("loaded job must ignore plist B")
        });
        assert_eq!(check.binary.as_deref(), missing.to_str());
        assert!(
            check
                .problem
                .expect("missing A binary")
                .contains("missing (or not executable)")
        );
        let check = macos_check(Ok(None), true, || {
            wrapper_program(&std::fs::read_to_string(&wrapper_b).expect("wrapper B"))
        });
        assert_eq!(check.binary.as_deref(), healthy.to_str());
        assert!(check.problem.is_none());
        std::fs::remove_file(wrapper_a).expect("remove A");
        let check = macos_check(Ok(Some(loaded)), false, || {
            panic!("missing loaded wrapper must not fall back to B")
        });
        assert!(check.installed);
        assert!(check.problem.expect("unknown wrapper").contains("unknown"));
    }

    #[test]
    fn macos_unknown_loaded_job_or_query_failure_never_uses_the_disk_plist() {
        for loaded in [
            Ok(Some("unrecognized launchctl output".into())),
            Err(anyhow::anyhow!("query failed")),
        ] {
            let check = macos_check(loaded, false, || {
                panic!("only confirmed absence allows plist fallback")
            });
            assert!(check.installed);
            assert!(check.binary.is_none());
            assert!(check.problem.expect("unknown").contains("unknown"));
        }
        assert!(!macos_check(Ok(None), false, || None).installed);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn plutil_reads_the_installed_wrapper_argument_including_xml_escapes() {
        let dir = tempfile::tempdir().expect("dir");
        let wrapper = dir.path().join("custom & 'é' wrapper.sh");
        let body =
            super::super::text::render_macos_service_wrapper("/opt/wsmp", &[]).expect("wrapper");
        std::fs::write(&wrapper, body).expect("write wrapper");
        let plist = dir.path().join("relay.plist");
        let body = super::super::text::render_launch_agent_plist(
            "gui/501",
            super::super::MACOS_LABEL,
            wrapper.to_str().expect("path"),
            "/tmp",
            "/tmp/out",
            "/tmp/err",
        )
        .expect("plist");
        std::fs::write(&plist, body).expect("write plist");
        assert_eq!(
            plist_program(&plist, |file| {
                super::super::files::macos_plist_value(file, "ProgramArguments.0")
            })
            .as_deref(),
            Some("/opt/wsmp")
        );
    }
}
