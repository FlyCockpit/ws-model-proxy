//! Verified systemd operations, with no real user manager in tests.
use anyhow::{Context, Result};

pub(crate) trait Systemctl {
    fn run(&mut self, args: &[&str]) -> Result<(bool, String)>;
}

#[cfg(target_os = "linux")]
pub(crate) struct UserSystemctl;

#[cfg(target_os = "linux")]
impl Systemctl for UserSystemctl {
    fn run(&mut self, args: &[&str]) -> Result<(bool, String)> {
        let args: Vec<String> = std::iter::once("--user")
            .chain(args.iter().copied())
            .map(str::to_string)
            .collect();
        crate::process::bounded_run::management::run_bounded(
            "systemctl",
            &args,
            &super::user_bus_env(),
            std::time::Duration::from_secs(15),
        )
    }
}

pub(crate) fn checked(sys: &mut dyn Systemctl, args: &[&str]) -> Result<()> {
    let (ok, text) = sys.run(args)?;
    anyhow::ensure!(
        ok,
        "`systemctl --user {}` failed: {}",
        args.join(" "),
        text.trim()
    );
    Ok(())
}

pub(crate) fn property<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    text.lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
}

/// Even a nonzero show can reliably say not-found. A bus failure cannot.
pub(crate) fn show(sys: &mut dyn Systemctl, unit: &str) -> Result<String> {
    let (ok, text) = sys.run(&["show", unit, "-p", "LoadState,ActiveState"])?;
    anyhow::ensure!(
        (ok || property(&text, "LoadState") == Some("not-found"))
            && property(&text, "LoadState").is_some()
            && property(&text, "ActiveState").is_some(),
        "could not query `{unit}`: {}",
        text.trim()
    );
    Ok(text)
}

pub(crate) fn stopped(text: &str) -> bool {
    matches!(property(text, "ActiveState"), Some("inactive" | "failed"))
}

/// Stop, confirm stopped, then disable. Never delete a file on these failures.
pub(crate) fn stop_disable(sys: &mut dyn Systemctl, unit: &str, file: bool) -> Result<bool> {
    let before =
        show(sys, unit).context("query the service before stopping it; nothing removed")?;
    if !file && property(&before, "LoadState") == Some("not-found") && stopped(&before) {
        return Ok(false);
    }
    checked(sys, &["stop", unit]).context("stop the service; nothing removed or disabled")?;
    let after =
        show(sys, unit).context("confirm the service stopped; nothing removed or disabled")?;
    anyhow::ensure!(
        stopped(&after),
        "`{unit}` is still `{}`; stop it before uninstalling; nothing removed or disabled",
        property(&after, "ActiveState").unwrap_or("unknown")
    );
    checked(sys, &["disable", unit]).context("disable the service; nothing removed")?;
    Ok(true)
}

/// A deleted unit can still have a failed state. Clear that tombstone too;
/// only an unknown, inactive unit has nothing for reset-failed to reset.
pub(crate) fn reset_failed(sys: &mut dyn Systemctl, unit: &str) -> Result<()> {
    let state = show(sys, unit)?;
    if property(&state, "LoadState") != Some("not-found")
        || property(&state, "ActiveState") == Some("failed")
    {
        checked(sys, &["reset-failed", unit])?;
    }
    Ok(())
}

/// A timer must be stopped even when its files have already gone. Its
/// service may be the rollback calling this, so it is never stopped here.
pub(crate) fn remove_timer(
    sys: &mut dyn Systemctl,
    timer: &str,
    service: &str,
    timer_file: bool,
    remove_files: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let state = show(sys, timer)?;
    if property(&state, "LoadState") != Some("not-found") || !stopped(&state) {
        checked(sys, &["stop", timer])?;
        anyhow::ensure!(
            stopped(&show(sys, timer)?),
            "update dead-man timer `{timer}` did not stop"
        );
    }
    if timer_file {
        checked(sys, &["disable", timer])?;
    }
    remove_files()?;
    checked(sys, &["daemon-reload"])?;
    for unit in [timer, service] {
        reset_failed(sys, unit)?;
    }
    anyhow::ensure!(
        stopped(&show(sys, timer)?),
        "update dead-man timer `{timer}` is still active"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    struct Fake {
        replies: VecDeque<Result<(bool, String)>>,
        calls: Vec<String>,
    }
    impl Systemctl for Fake {
        fn run(&mut self, args: &[&str]) -> Result<(bool, String)> {
            self.calls.push(args.join(" "));
            self.replies.pop_front().expect("scripted call")
        }
    }
    fn state(load: &str, active: &str) -> Result<(bool, String)> {
        Ok((
            load != "not-found",
            format!("LoadState={load}\nActiveState={active}\n"),
        ))
    }
    #[test]
    fn a_deleted_failed_unit_is_reset_and_reset_errors_are_reported() {
        for load in ["loaded", "not-found"] {
            for ok in [true, false] {
                let mut fake = Fake {
                    replies: VecDeque::from([
                        state(load, "failed"),
                        Ok((ok, "reset response".into())),
                    ]),
                    calls: vec![],
                };
                assert_eq!(reset_failed(&mut fake, "d.service").is_ok(), ok);
                assert_eq!(fake.calls.last().expect("reset"), "reset-failed d.service");
            }
        }
        let mut fake = Fake {
            replies: VecDeque::from([state("not-found", "inactive")]),
            calls: vec![],
        };
        reset_failed(&mut fake, "d.service").expect("nothing to reset");
        assert_eq!(fake.calls.len(), 1);
    }

    fn timer_replies() -> Vec<Result<(bool, String)>> {
        vec![
            state("loaded", "active"),
            Ok((true, String::new())),
            state("loaded", "inactive"),
            Ok((true, String::new())),
            state("not-found", "inactive"),
            state("not-found", "inactive"),
            state("not-found", "inactive"),
        ]
    }
    #[test]
    fn loaded_timer_with_no_files_is_stopped_and_verified() {
        let mut fake = Fake {
            replies: timer_replies().into(),
            calls: vec![],
        };
        remove_timer(&mut fake, "d.timer", "d.service", false, || Ok(())).expect("removed");
        assert!(fake.calls.contains(&"stop d.timer".into()));
        assert!(
            !fake
                .calls
                .iter()
                .any(|call| call.starts_with("disable") || call == "stop d.service")
        );
    }
    #[test]
    fn timer_removal_propagates_each_manager_and_file_failure() {
        for failed in 0..7 {
            let mut replies = timer_replies();
            replies[failed] = Err(anyhow::anyhow!("refused"));
            let mut fake = Fake {
                replies: replies.into(),
                calls: vec![],
            };
            assert!(remove_timer(&mut fake, "d.timer", "d.service", false, || Ok(())).is_err());
            assert_eq!(fake.calls.len(), failed + 1);
        }
        let mut replies = timer_replies();
        replies.insert(3, Ok((false, "disable refused".into())));
        let mut fake = Fake {
            replies: replies.into(),
            calls: vec![],
        };
        assert!(remove_timer(&mut fake, "d.timer", "d.service", true, || Ok(())).is_err());
        assert_eq!(fake.calls.last().expect("disable"), "disable d.timer");
        let mut fake = Fake {
            replies: timer_replies().into(),
            calls: vec![],
        };
        assert!(
            remove_timer(&mut fake, "d.timer", "d.service", false, || Err(
                anyhow::anyhow!("file refused")
            ))
            .is_err()
        );
        assert!(!fake.calls.contains(&"daemon-reload".into()));
        let mut replies = timer_replies();
        replies[6] = state("loaded", "active");
        let mut fake = Fake {
            replies: replies.into(),
            calls: vec![],
        };
        assert!(remove_timer(&mut fake, "d.timer", "d.service", false, || Ok(())).is_err());
    }

    #[test]
    fn uninstall_stops_confirms_and_disables_in_order() {
        for active in ["inactive", "failed"] {
            let mut fake = Fake {
                replies: VecDeque::from([
                    state("loaded", "active"),
                    Ok((true, String::new())),
                    state("loaded", active),
                    Ok((true, String::new())),
                ]),
                calls: vec![],
            };
            assert!(stop_disable(&mut fake, "wsmp.service", true).expect("stop"));
            assert_eq!(
                fake.calls,
                [
                    "show wsmp.service -p LoadState,ActiveState",
                    "stop wsmp.service",
                    "show wsmp.service -p LoadState,ActiveState",
                    "disable wsmp.service"
                ]
            );
        }
    }
    #[test]
    fn every_failure_stops_before_the_next_step() {
        for failed in 0..4 {
            let mut replies = vec![
                state("loaded", "active"),
                Ok((true, String::new())),
                state("loaded", "inactive"),
                Ok((true, String::new())),
            ];
            replies[failed] = Err(anyhow::anyhow!("refused"));
            let mut fake = Fake {
                replies: replies.into(),
                calls: vec![],
            };
            assert!(stop_disable(&mut fake, "wsmp.service", true).is_err());
            assert_eq!(fake.calls.len(), failed + 1);
        }
        let mut fake = Fake {
            replies: VecDeque::from([
                state("loaded", "active"),
                Ok((true, String::new())),
                state("loaded", "active"),
            ]),
            calls: vec![],
        };
        assert!(stop_disable(&mut fake, "wsmp.service", false).is_err());
        assert_eq!(fake.calls.len(), 3);
    }
    #[test]
    fn absent_is_success_but_a_failed_query_is_not_absence() {
        let mut fake = Fake {
            replies: VecDeque::from([state("not-found", "inactive")]),
            calls: vec![],
        };
        assert!(!stop_disable(&mut fake, "wsmp.service", false).expect("absent"));
        let mut fake = Fake {
            replies: VecDeque::from([Ok((false, "no bus".into()))]),
            calls: vec![],
        };
        assert!(stop_disable(&mut fake, "wsmp.service", false).is_err());
    }
}
