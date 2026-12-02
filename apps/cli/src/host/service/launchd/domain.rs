//! Session domains: keep an existing relay where launchd has it; install
//! into the desktop when available, otherwise the user's background session.
use super::{Launchctl, Polled, agent_output, launchctl_failed, poll_launchd, unload_agent};
use anyhow::{Context, Result};
use std::time::Instant;

/// Domain queries have a different absence status from job queries (113).
fn exists(ctl: &mut dyn Launchctl, domain: &str, deadline: Instant) -> Result<bool> {
    poll_launchd(
        ctl,
        deadline,
        |ctl| {
            let left = deadline.saturating_duration_since(ctl.now());
            if left.is_zero() {
                return Ok(Polled::Again(anyhow::anyhow!(
                    "no time left to query `{domain}`"
                )));
            }
            Ok(match ctl.run(&["print", domain], left) {
                Ok(ran) if ran.code == Some(0) => Polled::Done(true),
                Ok(ran) if ran.code == Some(112) => Polled::Done(false),
                Ok(ran) => Polled::Again(launchctl_failed(&["print", domain], &ran)),
                Err(error) => Polled::Again(error),
            })
        },
        |error| {
            error.context(format!("launchd did not say whether domain `{domain}` exists; check `launchctl print {domain}` and try again"))
        },
    )
}

fn job(
    ctl: &mut dyn Launchctl,
    domain: &str,
    label: &str,
    deadline: Instant,
) -> Result<Option<String>> {
    if !exists(ctl, domain, deadline)? {
        return Ok(None);
    }
    agent_output(ctl, &format!("{domain}/{label}"), deadline)
}

/// Prefer the domain that already holds the relay, gui first if both do.
pub(crate) fn choose(
    ctl: &mut dyn Launchctl,
    uid: &str,
    label: &str,
    deadline: Instant,
) -> Result<String> {
    match loaded_job(ctl, uid, label, deadline)? {
        Some((domain, _)) => Ok(domain),
        None => for_install(ctl, uid, deadline),
    }
}

/// Read the loaded definition, gui first. None means both jobs are confirmed absent.
pub(crate) fn loaded_job(
    ctl: &mut dyn Launchctl,
    uid: &str,
    label: &str,
    deadline: Instant,
) -> Result<Option<(String, String)>> {
    for domain in [format!("gui/{uid}"), format!("user/{uid}")] {
        if let Some(text) = job(ctl, &domain, label, deadline)? {
            return Ok(Some((domain, text)));
        }
    }
    Ok(None)
}

/// A new install prefers gui, regardless of where an older copy runs.
pub(crate) fn for_install(ctl: &mut dyn Launchctl, uid: &str, deadline: Instant) -> Result<String> {
    Ok(if exists(ctl, &format!("gui/{uid}"), deadline)? {
        format!("gui/{uid}")
    } else {
        format!("user/{uid}")
    })
}

/// Confirm the one-shot job is unloaded before removing its persistence.
/// Self-removal has a different order because bootout can kill its caller.
pub(crate) fn remove_job_for_uninstall(
    ctl: &mut dyn Launchctl,
    uid: &str,
    label: &str,
    file: &std::path::Path,
    deadline: Instant,
) -> Result<()> {
    unload_jobs(ctl, uid, label, deadline)?;
    match std::fs::remove_file(file) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).with_context(|| format!("removing `{}`", file.display())),
    }
    anyhow::ensure!(
        job_outputs(ctl, uid, label, deadline)?.is_empty() && !file.exists(),
        "update dead-man `{label}` is still present"
    );
    Ok(())
}

/// All copies, including a dead-man in a domain the relay has since left.
pub(crate) fn job_outputs(
    ctl: &mut dyn Launchctl,
    uid: &str,
    label: &str,
    deadline: Instant,
) -> Result<Vec<(String, String)>> {
    let mut outputs = Vec::new();
    for domain in [format!("gui/{uid}"), format!("user/{uid}")] {
        if let Some(text) = job(ctl, &domain, label, deadline)? {
            outputs.push((domain, text));
        }
    }
    Ok(outputs)
}

pub(crate) fn unload_jobs(
    ctl: &mut dyn Launchctl,
    uid: &str,
    label: &str,
    deadline: Instant,
) -> Result<bool> {
    let mut unloaded = false;
    for domain in [format!("gui/{uid}"), format!("user/{uid}")] {
        if exists(ctl, &domain, deadline)? {
            unloaded |= unload_agent(ctl, &format!("{domain}/{label}"), deadline)?;
        }
    }
    Ok(unloaded)
}

/// Load a one-shot job in the selected session, through the same seam.
pub(crate) fn bootstrap_job(
    ctl: &mut dyn Launchctl,
    domain: &str,
    file: &str,
    deadline: Instant,
) -> Result<()> {
    let args = ["bootstrap", domain, file];
    let left = deadline.saturating_duration_since(ctl.now());
    anyhow::ensure!(!left.is_zero(), "no time left to bootstrap into `{domain}`");
    let ran = ctl.run(&args, left)?;
    super::launchctl_ok(&args, ran).with_context(|| format!("loading the update dead-man into `{domain}`; check `launchctl bootstrap {domain} '{}'`", super::super::text::shell_single_quote(file)))
}

/// Before loading a GUI install, unload any background copy and wait for
/// its name to disappear. Then the usual verified reload handles this domain.
pub(crate) fn install_agent(
    ctl: &mut dyn Launchctl,
    domain: &str,
    label: &str,
    file: &str,
    deadline: Instant,
) -> Result<()> {
    if let Some(uid) = domain.strip_prefix("gui/") {
        let background = format!("user/{uid}");
        if exists(ctl, &background, deadline)? {
            unload_agent(ctl, &format!("{background}/{label}"), deadline).context(
                "unload the background relay before installing into the desktop session",
            )?;
        }
    }
    super::restart_launch_agent(
        ctl,
        super::LaunchAgentCaller::Install,
        domain,
        &format!("{domain}/{label}"),
        file,
        deadline,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::bounded_run::management::Exited;
    use std::{
        collections::{BTreeMap, VecDeque},
        time::Duration,
    };

    struct Fake {
        start: Instant,
        elapsed: Duration,
        gui: bool,
        jobs: BTreeMap<String, String>,
        unknown: VecDeque<Option<i32>>,
        always_unknown: bool,
        bootout_fails: bool,
        bootstrap_fails: bool,
        unload_after: usize,
        unloading: BTreeMap<String, usize>,
        calls: Vec<String>,
    }
    impl Fake {
        fn new(gui: bool) -> Self {
            Self {
                start: Instant::now(),
                elapsed: Duration::ZERO,
                gui,
                jobs: BTreeMap::new(),
                unknown: VecDeque::new(),
                always_unknown: false,
                bootout_fails: false,
                bootstrap_fails: false,
                unload_after: 0,
                unloading: BTreeMap::new(),
                calls: vec![],
            }
        }
        fn deadline(&self) -> Instant {
            self.start + Duration::from_secs(3)
        }
        fn add(&mut self, domain: &str, label: &str) {
            let job = format!("{domain}/{label}");
            self.unloading.remove(&job);
            self.jobs.insert(job, "state = running".into());
        }
    }
    #[test]
    fn loaded_definition_uses_gui_then_user_and_requires_confirmed_absence() {
        let mut ctl = Fake::new(true);
        ctl.add("gui/501", "relay");
        ctl.add("user/501", "relay");
        let deadline = ctl.deadline();
        assert_eq!(
            loaded_job(&mut ctl, "501", "relay", deadline)
                .expect("gui")
                .expect("job")
                .0,
            "gui/501"
        );
        assert!(!ctl.calls.iter().any(|call| call.contains("user/501")));
        ctl.jobs.remove("gui/501/relay");
        assert_eq!(
            loaded_job(&mut ctl, "501", "relay", deadline)
                .expect("user")
                .expect("job")
                .0,
            "user/501"
        );
        ctl.jobs.clear();
        assert!(
            loaded_job(&mut ctl, "501", "relay", deadline)
                .expect("absent")
                .is_none()
        );
        ctl.always_unknown = true;
        assert!(loaded_job(&mut ctl, "501", "relay", deadline).is_err());
    }

    #[test]
    fn final_unload_catches_a_job_reloaded_between_the_second_stop_and_plist_deletion() {
        let dir = tempfile::tempdir().expect("dir");
        let plist = dir.path().join("relay.plist");
        std::fs::write(&plist, "fake plist").expect("plist");
        let mut ctl = Fake::new(true);
        ctl.add("gui/501", "relay");
        let deadline = ctl.deadline();
        assert!(unload_jobs(&mut ctl, "501", "relay", deadline).expect("first stop"));
        assert!(!unload_jobs(&mut ctl, "501", "relay", deadline).expect("second stop"));
        // A paused updater resumes bootstrap while the plist still exists.
        ctl.add("gui/501", "relay");
        std::fs::remove_file(&plist).expect("remove persistence");
        assert!(unload_jobs(&mut ctl, "501", "relay", deadline).expect("final unload"));
        assert!(
            job_outputs(&mut ctl, "501", "relay", deadline)
                .expect("confirmed gone")
                .is_empty()
        );
        assert!(!plist.exists());
    }

    impl Launchctl for Fake {
        fn run(&mut self, args: &[&str], timeout: Duration) -> Result<Exited> {
            assert!(!timeout.is_zero());
            self.calls.push(args.join(" "));
            self.elapsed += Duration::from_millis(10);
            let out = |code, text: &str| {
                Ok(Exited {
                    code: Some(code),
                    stdout: text.into(),
                    stderr: String::new(),
                })
            };
            match args[0] {
                "print" if args[1] == "gui/501" => {
                    if self.always_unknown {
                        return out(5, "no answer");
                    }
                    if let Some(code) = self.unknown.pop_front() {
                        return match code {
                            Some(code) => out(code, "transient"),
                            None => Err(anyhow::anyhow!("could not run")),
                        };
                    }
                    out(if self.gui { 0 } else { 112 }, "")
                }
                "print" if args[1] == "user/501" => out(0, ""),
                "print" => {
                    if let Some(left) = self.unloading.get_mut(args[1]) {
                        if *left == 0 {
                            self.jobs.remove(args[1]);
                        } else {
                            *left -= 1;
                        }
                    }
                    match self.jobs.get(args[1]) {
                        Some(text) => out(0, text),
                        None => out(113, "not loaded"),
                    }
                }
                "bootout" => {
                    if self.bootout_fails {
                        return out(5, "bootout refused");
                    }
                    self.unloading.insert(args[1].into(), self.unload_after);
                    out(0, "")
                }
                "bootstrap" if self.bootstrap_fails => out(5, "bootstrap refused"),
                "bootstrap" => {
                    self.add(args[1], "relay");
                    out(0, "")
                }
                "kickstart" => out(0, ""),
                _ => panic!("unexpected {args:?}"),
            }
        }
        fn now(&self) -> Instant {
            self.start + self.elapsed
        }
        fn sleep(&mut self, pause: Duration) {
            self.elapsed += pause;
        }
    }
    #[test]
    fn deadman_bootstrap_uses_the_selected_domain_and_reports_failure() {
        for domain in ["gui/501", "user/501"] {
            let mut ctl = Fake::new(true);
            let deadline = ctl.deadline();
            bootstrap_job(&mut ctl, domain, "/a b/deadman.plist", deadline).expect("loaded");
            assert_eq!(
                ctl.calls,
                [format!("bootstrap {domain} /a b/deadman.plist")]
            );
            ctl.bootstrap_fails = true;
            let error =
                bootstrap_job(&mut ctl, domain, "/deadman.plist", deadline).expect_err("refused");
            assert!(format!("{error:#}").contains(domain));
        }
    }

    #[test]
    fn selection_prefers_a_loaded_relay_then_gui_else_confirmed_background() {
        for (gui, loaded, expected) in [
            (true, None, "gui/501"),
            (false, None, "user/501"),
            (true, Some("user/501"), "user/501"),
            (true, Some("gui/501"), "gui/501"),
            (false, Some("user/501"), "user/501"),
        ] {
            let mut ctl = Fake::new(gui);
            if let Some(domain) = loaded {
                ctl.add(domain, "relay");
            }
            let deadline = ctl.deadline();
            assert_eq!(
                choose(&mut ctl, "501", "relay", deadline).expect("domain"),
                expected
            );
        }
        let mut ctl = Fake::new(true);
        ctl.add("gui/501", "relay");
        ctl.add("user/501", "relay");
        let deadline = ctl.deadline();
        assert_eq!(
            choose(&mut ctl, "501", "relay", deadline).expect("gui first"),
            "gui/501"
        );
    }
    #[test]
    fn an_unknown_domain_answer_is_retried_and_never_guessed() {
        for code in [None, Some(5), Some(113)] {
            let mut ctl = Fake::new(false);
            ctl.unknown.push_back(code);
            let deadline = ctl.deadline();
            assert_eq!(
                for_install(&mut ctl, "501", deadline).expect("retry then 112"),
                "user/501"
            );
            assert_eq!(ctl.calls, ["print gui/501", "print gui/501"]);
        }
        let mut ctl = Fake::new(false);
        ctl.always_unknown = true;
        let deadline = ctl.deadline();
        let error = for_install(&mut ctl, "501", deadline).expect_err("unknown");
        assert!(format!("{error:#}").contains("gui/501"));
        assert!(ctl.now() <= deadline);
        assert!(ctl.calls.iter().all(|call| call == "print gui/501"));
    }
    #[test]
    fn install_moves_background_to_gui_only_after_confirmed_unload() {
        let mut ctl = Fake::new(true);
        ctl.add("user/501", "relay");
        ctl.unload_after = 2;
        let deadline = ctl.deadline();
        let domain = for_install(&mut ctl, "501", deadline).expect("gui");
        install_agent(&mut ctl, &domain, "relay", "/a b/relay.plist", deadline).expect("install");
        assert!(ctl.jobs.contains_key("gui/501/relay"));
        assert!(!ctl.jobs.contains_key("user/501/relay"));
        let bootout = ctl
            .calls
            .iter()
            .position(|call| call == "bootout user/501/relay")
            .expect("bootout");
        let bootstrap = ctl
            .calls
            .iter()
            .position(|call| call == "bootstrap gui/501 /a b/relay.plist")
            .expect("bootstrap");
        assert!(bootstrap > bootout + 3, "waited for multiple print replies");
        let mut ctl = Fake::new(true);
        ctl.add("user/501", "relay");
        ctl.bootout_fails = true;
        let deadline = ctl.deadline();
        assert!(install_agent(&mut ctl, "gui/501", "relay", "/relay.plist", deadline).is_err());
        assert!(!ctl.calls.iter().any(|call| call.starts_with("bootstrap")));
    }
    #[test]
    fn ssh_install_uses_user_and_uninstall_unloads_both_copies() {
        let mut ctl = Fake::new(false);
        let deadline = ctl.deadline();
        let domain = for_install(&mut ctl, "501", deadline).expect("user");
        install_agent(&mut ctl, &domain, "relay", "/relay.plist", deadline).expect("ssh install");
        assert!(ctl.jobs.contains_key("user/501/relay"));
        assert!(
            ctl.calls
                .iter()
                .all(|call| !call.starts_with("bootstrap gui/"))
        );
        ctl.gui = true;
        ctl.add("gui/501", "relay");
        assert!(unload_jobs(&mut ctl, "501", "relay", deadline).expect("uninstalled"));
        assert!(ctl.jobs.is_empty());
        assert!(!unload_jobs(&mut ctl, "501", "relay", deadline).expect("already gone"));
    }
    #[test]
    fn deadman_search_includes_the_domain_the_relay_left() {
        let mut ctl = Fake::new(true);
        ctl.add("gui/501", "relay");
        ctl.add("user/501", "deadman");
        let deadline = ctl.deadline();
        assert_eq!(
            choose(&mut ctl, "501", "relay", deadline).expect("relay"),
            "gui/501"
        );
        let jobs = job_outputs(&mut ctl, "501", "deadman", deadline).expect("deadman");
        assert_eq!(jobs[0].0, "user/501");
        assert!(unload_jobs(&mut ctl, "501", "deadman", deadline).expect("deadman removed"));
        assert!(ctl.jobs.contains_key("gui/501/relay"));
    }
    #[test]
    fn uninstall_keeps_deadman_plist_until_bootout_and_absence_are_confirmed() {
        for failure in ["", "bootout", "still loaded"] {
            let dir = tempfile::tempdir().expect("dir");
            let file = dir.path().join("deadman.plist");
            std::fs::write(&file, "persist across reboot").expect("plist");
            let mut ctl = Fake::new(true);
            ctl.add("gui/501", "deadman");
            ctl.bootout_fails = failure == "bootout";
            ctl.unload_after = if failure == "still loaded" {
                usize::MAX
            } else {
                2
            };
            let deadline = ctl.deadline();
            let result = remove_job_for_uninstall(&mut ctl, "501", "deadman", &file, deadline);
            assert_eq!(result.is_err(), !failure.is_empty(), "{failure}");
            assert_eq!(file.exists(), !failure.is_empty(), "{failure}");
            if failure.is_empty() {
                assert!(ctl.jobs.is_empty());
                remove_job_for_uninstall(&mut ctl, "501", "deadman", &file, deadline)
                    .expect("already gone");
            }
        }
    }
}
