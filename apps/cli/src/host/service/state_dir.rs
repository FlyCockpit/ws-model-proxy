//! Read the state path pinned by the installed service. Never execute its text.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

pub(crate) fn override_dir(current: &Path, installed: Option<PathBuf>) -> Option<PathBuf> {
    installed.filter(|dir| dir != current)
}

#[cfg(any(target_os = "linux", test))]
fn systemd_words(text: &str) -> Option<Vec<String>> {
    let mut rest = text.trim();
    let mut words = Vec::new();
    while !rest.is_empty() {
        let mut encoded = String::new();
        let mut chars = rest.char_indices();
        let quoted = rest.starts_with('"');
        if quoted {
            chars.next();
        }
        let mut end = None;
        while let Some((at, ch)) = chars.next() {
            if ch == '\\' {
                encoded.push(ch);
                encoded.push(chars.next()?.1);
            } else if (quoted && ch == '"') || (!quoted && ch.is_whitespace()) {
                end = Some(at + ch.len_utf8());
                break;
            } else if !quoted && ch == '"' {
                return None;
            } else {
                encoded.push(ch);
            }
        }
        let end = match end {
            Some(end) => end,
            None if !quoted => rest.len(),
            None => return None,
        };
        if quoted && !rest[end..].is_empty() && !rest[end..].starts_with(char::is_whitespace) {
            return None;
        }
        words.push(super::binary::unescape_systemd(&encoded)?);
        rest = rest[end..].trim_start();
    }
    Some(words)
}

#[cfg(any(target_os = "linux", test))]
fn environment_dir(text: &str, unit_file: bool) -> Option<String> {
    let words = systemd_words(text)?;
    let mut dir = None;
    for word in words {
        if let Some(value) = word.strip_prefix("WSMP_STATE_DIR=") {
            // Unit files expand specifiers; show has already expanded them.
            let value = if unit_file {
                let mut decoded = String::new();
                let mut chars = value.chars();
                while let Some(ch) = chars.next() {
                    if ch == '%' && chars.next()? != '%' {
                        return None;
                    }
                    decoded.push(ch);
                }
                decoded
            } else {
                value.to_owned()
            };
            if dir.is_some() || !value.starts_with('/') || value.chars().any(char::is_control) {
                return None;
            }
            dir = Some(value);
        }
    }
    dir
}

#[cfg(any(target_os = "linux", test))]
fn systemd_show_dir(text: &str) -> Option<String> {
    environment_dir(super::systemd::property(text, "Environment")?, false)
}

#[cfg(any(target_os = "linux", test))]
fn systemd_unit_dir(text: &str) -> Option<String> {
    let mut service = false;
    let mut dir = None;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            service = line == "[Service]";
        } else if service && let Some(value) = line.strip_prefix("Environment=") {
            let words = systemd_words(value)?;
            if words.is_empty() {
                dir = None; // Environment= resets earlier assignments.
            } else if words.iter().any(|word| word.starts_with("WSMP_STATE_DIR=")) {
                dir = Some(environment_dir(value, true)?);
            }
        }
    }
    dir
}

#[cfg(any(target_os = "macos", test))]
fn wrapper_dir(text: &str) -> Option<String> {
    let mut matches = text
        .lines()
        .filter_map(|line| line.strip_prefix("export WSMP_STATE_DIR="));
    let encoded = matches.next()?.strip_prefix('\'')?.strip_suffix('\'')?;
    let dir = encoded.replace("'\"'\"'", "'");
    if matches.next().is_some()
        || super::text::shell_single_quote(&dir) != encoded
        || !dir.starts_with('/')
        || dir.chars().any(char::is_control)
    {
        return None;
    }
    Some(dir)
}

#[cfg(any(windows, test))]
pub(super) fn task_dir(xml: &str) -> Option<String> {
    let (_, rest) = xml.split_once("<Arguments>")?;
    let (args, _) = rest.split_once("</Arguments>")?;
    let words = super::binary::windows_words(&super::binary::xml_unescape(args))?;
    if words.first()? != "--headless" || words.get(2)? != "run" {
        return None;
    }
    // Accept only the generated run options, so an option-looking path
    // cannot accidentally select the directory of a hand-written command.
    let mut args = words[3..].iter();
    if args.next()? != "--service" {
        return None;
    }
    let mut dir = None;
    while let Some(option) = args.next() {
        if !matches!(option.as_str(), "--config" | "--state-dir" | "--log-file") {
            return None;
        }
        let value = args.next()?;
        if option == "--state-dir" {
            if dir.is_some() || value.is_empty() || value.chars().any(char::is_control) {
                return None;
            }
            dir = Some(value.clone());
        }
    }
    dir
}

/// A loaded unit's Environment is already the effective definition, including
/// drop-ins. An unreadable/malformed value must never select a different lock.
#[cfg(any(target_os = "linux", test))]
fn systemd_dir(
    sys: &mut dyn super::systemd::Systemctl,
    disk: impl FnOnce() -> Result<Option<String>>,
) -> Result<Option<PathBuf>> {
    let (ok, text) = sys.run(&["show", "wsmp.service", "-p", "LoadState,Environment"])?;
    let dir = match super::systemd::property(&text, "LoadState") {
        Some("not-found") => disk()?
            .map(|text| {
                systemd_unit_dir(&text).context("cannot read WSMP_STATE_DIR from the unit file")
            })
            .transpose()?,
        Some("loaded") if ok => Some(
            systemd_show_dir(&text).context("cannot read WSMP_STATE_DIR from the loaded unit")?,
        ),
        _ => anyhow::bail!("systemd did not provide the loaded service definition"),
    };
    Ok(dir.map(PathBuf::from))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn read_optional(file: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(file) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("reading `{}`", file.display())),
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn installed() -> Result<Option<PathBuf>> {
    systemd_dir(&mut super::systemd::UserSystemctl, || {
        read_optional(&super::service_file()?)
    }).context("resolve the service state directory; check `systemctl --user show wsmp.service -p LoadState,Environment` and its unit file, then retry; nothing changed")
}

#[cfg(any(target_os = "macos", all(unix, test)))]
fn macos_dir(
    loaded: Result<Option<String>>,
    disk_wrapper: impl FnOnce() -> Result<Option<String>>,
) -> Result<Option<PathBuf>> {
    let wrapper = match loaded? {
        Some(text) => Some(
            super::binary::launchd_wrapper(&text)
                .context("cannot read the loaded job's wrapper path")?,
        ),
        None => disk_wrapper()?,
    };
    let Some(wrapper) = wrapper else {
        return Ok(None);
    };
    anyhow::ensure!(
        Path::new(&wrapper).is_absolute(),
        "the service wrapper path is not absolute"
    );
    let text = std::fs::read_to_string(&wrapper)
        .with_context(|| format!("reading service wrapper `{wrapper}`"))?;
    Ok(Some(PathBuf::from(wrapper_dir(&text).with_context(
        || format!("cannot read WSMP_STATE_DIR from service wrapper `{wrapper}`"),
    )?)))
}

#[cfg(target_os = "macos")]
pub(crate) fn installed() -> Result<Option<PathBuf>> {
    let loaded = super::launchd::domain::loaded_job(
        &mut super::launchd::SystemLaunchctl,
        &nix::unistd::Uid::effective().as_raw().to_string(),
        super::MACOS_LABEL,
        std::time::Instant::now() + super::FINITE_COMMAND_TIMEOUT,
    )
    .map(|job| job.map(|(_, text)| text));
    macos_dir(loaded, || {
        let file = super::service_file()?;
        if read_optional(&file)?.is_none() {
            return Ok(None);
        }
        Ok(Some(super::files::macos_plist_value(&file, "ProgramArguments.0")
            .context("cannot read ProgramArguments.0 from the service plist")?))
    }).context("resolve the service state directory; check the loaded job with `launchctl print gui/$(id -u)/com.flycockpit.wsmp` or `launchctl print user/$(id -u)/com.flycockpit.wsmp` and restore its wrapper, then retry; nothing changed")
}

/// Disk is authoritative only after Task Scheduler confirms absence.
#[cfg(any(windows, test))]
fn windows_dir(
    name: &str,
    presence: Result<super::task_names::Presence>,
    definition: impl FnOnce() -> Option<String>,
    disk: impl FnOnce() -> Result<Option<String>>,
) -> Result<Option<String>> {
    super::binary::registered_task_definition(presence, name, definition, disk)?
        .map(|xml| task_dir(&xml).context("cannot read --state-dir from the task definition"))
        .transpose()
}

#[cfg(windows)]
pub(crate) fn installed() -> Result<Option<PathBuf>> {
    let resolve = || -> Result<Option<PathBuf>> {
        use super::task_names::Tasks;
        let tasks = super::task_scheduler::SystemTasks;
        let (names, account) = super::task_scheduler::relay_task_names()?;
        let name = super::task_names::uninstall_name(&tasks, &names, &account)?;
        let dir = windows_dir(
            &name,
            tasks.exists(&name),
            || tasks.definition(&name),
            super::binary::kept_task_definition,
        )?
        .map(PathBuf::from);
        anyhow::ensure!(
            dir.as_ref().is_none_or(|dir| dir.is_absolute()),
            "the service state directory is not absolute"
        );
        Ok(dir)
    };
    resolve().context("resolve the service state directory; check `Export-ScheduledTask` for the relay task and restore its --state-dir definition, then retry; nothing changed")
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(crate) fn installed() -> Result<Option<PathBuf>> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeSystemd(Result<(bool, String)>);
    impl super::super::systemd::Systemctl for FakeSystemd {
        fn run(&mut self, args: &[&str]) -> Result<(bool, String)> {
            assert_eq!(
                args,
                ["show", "wsmp.service", "-p", "LoadState,Environment"]
            );
            std::mem::replace(&mut self.0, Err(anyhow::anyhow!("already queried")))
        }
    }

    #[test]
    fn linux_loaded_environment_selects_a_even_when_disk_now_pins_b() {
        let mut sys = FakeSystemd(Ok((
            true,
            "LoadState=loaded\nEnvironment=WSMP_STATE_DIR=/a".into(),
        )));
        assert_eq!(
            systemd_dir(&mut sys, || panic!("ignore disk B")).expect("A"),
            Some("/a".into())
        );
        let mut sys = FakeSystemd(Ok((false, "LoadState=not-found".into())));
        assert_eq!(
            systemd_dir(&mut sys, || Ok(Some(
                "[Service]\nEnvironment=WSMP_STATE_DIR=/b".into()
            )))
            .expect("disk after confirmed absence"),
            Some("/b".into())
        );
        let mut sys = FakeSystemd(Ok((false, "LoadState=not-found".into())));
        assert_eq!(systemd_dir(&mut sys, || Ok(None)).expect("absent"), None);
    }

    #[test]
    fn linux_unresolved_loaded_state_refuses_without_reading_disk() {
        for reply in [
            Ok((true, "LoadState=loaded\nEnvironment=".into())),
            Ok((
                true,
                "LoadState=loaded\nEnvironment=WSMP_STATE_DIR=relative".into(),
            )),
            Ok((
                false,
                "LoadState=loaded\nEnvironment=WSMP_STATE_DIR=/a".into(),
            )),
            Ok((false, "bus unavailable".into())),
            Err(anyhow::anyhow!("query failed")),
        ] {
            assert!(
                systemd_dir(&mut FakeSystemd(reply), || panic!("do not select disk B")).is_err()
            );
        }
        for disk in [
            Ok(Some("malformed unit".into())),
            Err(anyhow::anyhow!("unreadable unit")),
        ] {
            let mut sys = FakeSystemd(Ok((true, "LoadState=not-found".into())));
            assert!(systemd_dir(&mut sys, || disk).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_uninstall_selects_loaded_wrapper_a_and_disk_b_only_after_absence() {
        let dir = tempfile::tempdir().expect("dir");
        let wrapper = dir.path().join("wrapper a.sh");
        let body = super::super::text::render_macos_service_wrapper(
            "/opt/wsmp",
            &[("WSMP_STATE_DIR", "/state a".into())],
        )
        .expect("wrapper");
        std::fs::write(&wrapper, body).expect("write A");
        let loaded = format!("gui/501/relay = {{\nprogram = {}\n}}", wrapper.display());
        assert_eq!(
            macos_dir(Ok(Some(loaded.clone())), || panic!("ignore plist B")).expect("loaded A"),
            Some("/state a".into())
        );
        assert_eq!(
            macos_dir(Ok(None), || Ok(Some(
                wrapper.to_str().expect("path").into()
            )))
            .expect("disk wrapper after absence"),
            Some("/state a".into())
        );
        for body in [None, Some("unrecognized wrapper")] {
            match body {
                None => std::fs::remove_file(&wrapper).expect("remove A"),
                Some(body) => std::fs::write(&wrapper, body).expect("malformed A"),
            }
            assert!(
                macos_dir(Ok(Some(loaded.clone())), || panic!("never fall back to B")).is_err()
            );
        }
        for loaded in [
            Ok(Some("unknown loaded definition".into())),
            Err(anyhow::anyhow!("query failed")),
        ] {
            assert!(macos_dir(loaded, || panic!("absence not confirmed")).is_err());
        }
        assert_eq!(macos_dir(Ok(None), || Ok(None)).expect("absent"), None);
        assert!(macos_dir(Ok(None), || Err(anyhow::anyhow!("unreadable plist"))).is_err());
    }

    #[test]
    fn systemd_pinned_state_roundtrips_unit_and_effective_environment() {
        for dir in ["/custom/state", "/a b/é'\"\\$x/100% ready"] {
            let unit = super::super::text::render_systemd_user_unit(
                "/opt/wsmp",
                &[("WSMP_STATE_DIR", dir.into())],
            )
            .expect("unit");
            assert_eq!(systemd_unit_dir(&unit).as_deref(), Some(dir));
            // show uses the same C quoting, but specifiers are expanded.
            let quoted = super::super::text::systemd_environment("WSMP_STATE_DIR", dir)
                .expect("env")
                .replace("%%", "%");
            assert_eq!(
                systemd_show_dir(&format!("Environment=PATH=/bin {quoted}\n")).as_deref(),
                Some(dir)
            );
        }
        assert_eq!(
            systemd_show_dir("Environment=\"WSMP_STATE_DIR=/custom\\x20state\"").as_deref(),
            Some("/custom state")
        );
        assert_eq!(
            systemd_unit_dir("[Service]\nEnvironment=WSMP_STATE_DIR=/a\nEnvironment=\n"),
            None
        );
        assert_eq!(
            systemd_unit_dir("[Unit]\nEnvironment=WSMP_STATE_DIR=/a\n"),
            None
        );
        assert_eq!(
            systemd_unit_dir(
                "[Service]\nEnvironment=WSMP_STATE_DIR=/a\nEnvironment=WSMP_STATE_DIR=/b\n"
            )
            .as_deref(),
            Some("/b")
        );
    }

    #[test]
    fn unrecognized_state_paths_keep_the_current_directory() {
        for text in [
            "",
            "Environment=",
            "Environment=WSMP_STATE_DIR=relative",
            "Environment=WSMP_STATE_DIR=",
            "Environment=\"WSMP_STATE_DIR=/unterminated",
            r"Environment=WSMP_STATE_DIR=/a\q",
            "Environment=WSMP_STATE_DIR=/a WSMP_STATE_DIR=/b",
            "Environment=\"WSMP_STATE_DIR=/a\"garbage",
            r"Environment=WSMP_STATE_DIR=/a\x00",
        ] {
            assert_eq!(systemd_show_dir(text), None, "{text}");
        }
        assert_eq!(
            systemd_unit_dir("[Service]\nEnvironment=WSMP_STATE_DIR=/a%h"),
            None
        );
        let current = Path::new("/current");
        assert_eq!(override_dir(current, None), None);
        assert_eq!(override_dir(current, Some(current.into())), None);
        assert_eq!(
            override_dir(current, Some("/installed".into())),
            Some("/installed".into())
        );
    }

    #[test]
    fn macos_state_comes_from_the_generated_wrapper_without_shell_evaluation() {
        let dir = "/custom state/it's $HOME `x` \\ é";
        let wrapper = super::super::text::render_macos_service_wrapper(
            "/opt/wsmp",
            &[("WSMP_STATE_DIR", dir.into())],
        )
        .expect("wrapper");
        assert_eq!(wrapper_dir(&wrapper).as_deref(), Some(dir));
        for text in [
            "",
            "export WSMP_STATE_DIR=$HOME",
            "export WSMP_STATE_DIR='relative'",
            "export WSMP_STATE_DIR='/a'$(x)'b'",
            "export WSMP_STATE_DIR='/a'\nexport WSMP_STATE_DIR='/b'",
        ] {
            assert_eq!(wrapper_dir(text), None, "{text}");
        }
    }

    #[test]
    fn windows_registered_state_never_falls_back_to_a_different_disk_directory() {
        use super::super::task_names::Presence;
        let args = super::super::windows_task::arguments(r"C:\wsmp.exe", "c", r"C:\a", "l");
        let xml = super::super::windows_task::render_xml("S-1-5-21-1", &args, r"C:\");
        assert_eq!(
            windows_dir(
                "relay",
                Ok(Presence::Present),
                || Some(xml),
                || panic!("ignore disk B")
            )
            .expect("registered A"),
            Some(r"C:\a".into())
        );
        for xml in [None, Some("malformed definition".into())] {
            assert!(
                windows_dir(
                    "relay",
                    Ok(Presence::Present),
                    || xml,
                    || panic!("never lock B")
                )
                .is_err()
            );
        }
        let disk = || {
            Ok(Some(
                r"<Arguments>--headless wsmp run --service --state-dir C:\b</Arguments>".into(),
            ))
        };
        assert_eq!(
            windows_dir("relay", Ok(Presence::Absent), || panic!("absent"), disk)
                .expect("disk after absence"),
            Some(r"C:\b".into())
        );
        for presence in [
            Ok(Presence::Unreadable),
            Err(anyhow::anyhow!("query failed")),
        ] {
            assert!(
                windows_dir(
                    "relay",
                    presence,
                    || panic!("no export"),
                    || panic!("absence not confirmed")
                )
                .is_err()
            );
        }
        assert!(
            windows_dir(
                "relay",
                Ok(Presence::Absent),
                || None,
                || Err(anyhow::anyhow!("disk read failed"))
            )
            .is_err()
        );
        assert_eq!(
            windows_dir("relay", Ok(Presence::Absent), || None, || Ok(None)).expect("absent"),
            None
        );
    }

    #[test]
    fn windows_state_roundtrips_task_quoting_and_xml() {
        for dir in [r"C:\custom state\", "C:\\a & <b> 'é' \\\"x\\state"] {
            let args = super::super::windows_task::arguments(r"C:\wsmp.exe", "c", dir, "l");
            let xml = super::super::windows_task::render_xml("S-1-5-21-1", &args, "C:\\");
            assert_eq!(task_dir(&xml).as_deref(), Some(dir));
        }
        for args in [
            "garbage",
            "--headless wsmp run --service --state-dir",
            "--headless wsmp run --service --state-dir a --state-dir b",
            "--headless wsmp run --service --state-dir \"unterminated",
            "--headless wsmp run --unknown --state-dir x",
        ] {
            assert_eq!(task_dir(&format!("<Arguments>{args}</Arguments>")), None);
        }
    }
}
