//! Read-only verification: /End can leave a relay child paused before pipe creation.
use anyhow::{Context, Result};

#[derive(serde::Deserialize)]
struct Process {
    #[serde(rename = "ProcessId")]
    pid: u32,
    #[serde(rename = "CommandLine")]
    command_line: Option<String>,
}

fn is_relay(command_line: &str, state_dir: &str) -> Result<bool> {
    let words = super::super::binary::windows_words(command_line)
        .context("cannot parse a relay candidate's Windows command line")?;
    let args = words.get(1..).unwrap_or_default();
    Ok(args.iter().any(|arg| arg == "run")
        && args.iter().any(|arg| arg == "--service")
        && args.iter().enumerate().any(|(at, arg)| {
            let value = if arg == "--state-dir" {
                args.get(at + 1).map(String::as_str)
            } else {
                arg.strip_prefix("--state-dir=")
            };
            value.is_some_and(|value| value.eq_ignore_ascii_case(state_dir))
        }))
}

fn verify_output(output: &str, state_dir: &str) -> Result<()> {
    let processes: Vec<Process> =
        serde_json::from_str(output).context("read Win32_Process relay query JSON")?;
    for process in processes {
        // Windows hides command lines belonging to other accounts.
        let Some(command_line) = process.command_line.filter(|line| !line.trim().is_empty()) else {
            continue;
        };
        anyhow::ensure!(
            !is_relay(&command_line, state_dir)?,
            "relay process pid {} is still running for state directory `{state_dir}`; stop it and retry uninstall",
            process.pid
        );
    }
    Ok(())
}

fn program_name(definition: Option<&str>) -> Result<String> {
    match definition {
        None => Ok("wsmp.exe".into()),
        Some(xml) => {
            let program = super::super::binary::task_program(xml).context(
                "cannot read the relay task's program; restore its definition, then retry",
            )?;
            let name = program.rsplit(['\\', '/']).next().unwrap_or_default();
            anyhow::ensure!(
                !name.is_empty(),
                "the relay task's program has no file name"
            );
            Ok(name.into())
        }
    }
}

/// Captured before deleting definitions, so a renamed relay is checked at the end too.
#[derive(Debug)]
pub(crate) struct RelayProcesses {
    names: Vec<String>,
    state_dir: String,
}

impl RelayProcesses {
    #[cfg(windows)]
    pub(crate) fn new() -> Result<Self> {
        use super::super::task_names::Tasks;
        let tasks = super::SystemTasks;
        let (names, account) = super::relay_task_names()?;
        let task = super::super::task_names::uninstall_name(&tasks, &names, &account)?;
        let definition = super::super::binary::registered_task_definition(
            tasks.exists(&task),
            &task,
            || tasks.definition(&task),
            super::super::binary::kept_task_definition,
        )?;
        let mut definitions = vec![(task.clone(), definition)];
        if let Some(old) = &names.legacy
            && old != &task
            && tasks.exists(old)? == super::super::task_names::Presence::Present
        {
            let xml = super::super::binary::registered_task_definition(
                Ok(super::super::task_names::Presence::Present),
                old,
                || tasks.definition(old),
                || Ok(None),
            )?;
            if xml.as_deref().is_some_and(|xml| {
                super::super::task_names::task_owner(xml, &account)
                    == super::super::task_names::Owner::Ours
            }) {
                definitions.push((old.clone(), xml));
            }
        }
        Self::capture(&definitions, account.state_dir)
    }

    fn capture(definitions: &[(String, Option<String>)], state_dir: String) -> Result<Self> {
        let mut names = Vec::new();
        for (task, definition) in definitions {
            if let Some(xml) = definition {
                let dir = super::super::state_dir::task_dir(xml).with_context(|| {
                    format!("cannot read --state-dir from relay task `{task}`; restore its definition, then retry; nothing changed")
                })?;
                anyhow::ensure!(
                    dir.eq_ignore_ascii_case(&state_dir),
                    "relay tasks `{}` (state directory `{state_dir}`) and `{task}` (state directory `{dir}`) use different state directories; run `wsmp service install` once to retire the old task, then uninstall; nothing changed",
                    definitions[0].0
                );
            }
            let name = program_name(definition.as_deref())?;
            if !names
                .iter()
                .any(|old: &String| old.eq_ignore_ascii_case(&name))
            {
                names.push(name);
            }
        }
        Ok(Self { names, state_dir })
    }

    fn filter(&self) -> String {
        self.names
            .iter()
            .map(|name| format!("Name='{}'", name.replace('\'', "\\'")))
            .collect::<Vec<_>>()
            .join(" OR ")
    }

    #[cfg(windows)]
    pub(crate) fn verify(&self) -> Result<()> {
        // WQL escapes quotes with a backslash; PowerShell single-quoted strings
        // double their quotes. Never interpolate a definition as executable code.
        let filter = self.filter();
        let script = format!(
            "$ErrorActionPreference = 'Stop'; \
             [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
             ConvertTo-Json -Compress -InputObject @(Get-CimInstance -ClassName Win32_Process \
             -Filter '{}' -OperationTimeoutSec 10 -ErrorAction Stop | Select-Object ProcessId,CommandLine)",
            filter.replace('\'', "''")
        );
        let argv = ["-NoProfile", "-NonInteractive", "-Command", &script].map(str::to_string);
        let (ok, stdout, stderr) = crate::process::bounded_run::management::run_bounded_split(
            "powershell",
            &argv,
            &[],
            super::super::FINITE_COMMAND_TIMEOUT,
        )
        .context("query Win32_Process to verify relay exit; check PowerShell access, then retry")?;
        anyhow::ensure!(
            ok,
            "Win32_Process relay query failed: {}; check PowerShell access, then retry",
            stderr.trim()
        );
        anyhow::ensure!(
            stdout.len() < (1 << 20) - 4096,
            "Win32_Process relay query output is too long to verify; retry after reducing the process count"
        );
        self.verify_output(&stdout)
    }

    fn verify_output(&self, output: &str) -> Result<()> {
        verify_output(output, &self.state_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_owned_tasks_refuse_different_state_and_check_both_programs_for_pre_pipe_children() {
        let definition = |program, state| {
            let args = super::super::super::windows_task::arguments(program, "c", state, "l");
            Some(super::super::super::windows_task::render_xml(
                "sid", &args, "C:\\",
            ))
        };
        let mut definitions = vec![
            (
                "wsmp-relay-S-1-5-21-1".into(),
                definition(r"C:\bin\wsmp.exe", r"C:\a"),
            ),
            (
                "wsmp-relay-jo".into(),
                definition(r"C:\old\renamed.exe", r"C:\b"),
            ),
        ];
        let error = RelayProcesses::capture(&definitions, r"C:\a".into())
            .expect_err("refuse before either task can be mutated")
            .to_string();
        for expected in [
            "wsmp-relay-S-1-5-21-1",
            "wsmp-relay-jo",
            r"C:\a",
            r"C:\b",
            "wsmp service install",
            "then uninstall",
        ] {
            assert!(error.contains(expected), "{error}");
        }
        definitions[1].1 = definition(r"C:\old\renamed.exe", r"c:\A");
        let captured = RelayProcesses::capture(&definitions, r"C:\a".into()).expect("same state");
        assert_eq!(captured.filter(), "Name='wsmp.exe' OR Name='renamed.exe'");
        // /End removed the hosts, but the renamed legacy child has not opened its pipe yet.
        let rows = r#"[{"ProcessId":42,"CommandLine":"C:\\old\\renamed.exe run --service --state-dir C:\\a"}]"#;
        assert!(
            captured
                .verify_output(rows)
                .expect_err("legacy survivor")
                .to_string()
                .contains("pid 42")
        );
        captured.verify_output("[]").expect("both exited");
    }

    #[test]
    fn matches_only_service_relays_of_the_resolved_state_directory() {
        let state = r"C:\state a\";
        let command = format!(
            "{} run --service --state-dir {}",
            super::super::super::windows_task::quote_arg(r"C:\Program Files\wsmp.exe"),
            super::super::super::windows_task::quote_arg(state)
        );
        assert!(is_relay(&command, state).expect("quoted trailing slash"));
        assert!(is_relay(r"wsmp.exe --state-dir=C:\A run --service", r"c:\a").expect("equals"));
        for command in [
            r"wsmp.exe run --service --state-dir C:\b",
            r"wsmp.exe run --state-dir C:\a",
            r"wsmp.exe status --service --state-dir C:\a",
            r"wsmp.exe run --service --state-dir C:\ab",
            r"wsmp.exe run --service --state-dir",
            r"run --service --state-dir C:\a",
        ] {
            assert!(!is_relay(command, r"C:\a").expect("parse"), "{command}");
        }
        assert!(is_relay("wsmp.exe run --service --state-dir \"unterminated", state).is_err());
    }

    #[test]
    fn a_pre_pipe_survivor_is_an_error_with_its_pid_and_unreadable_accounts_are_ignored() {
        let rows = r#"[{"ProcessId":1,"CommandLine":null},{"ProcessId":2,"CommandLine":""},{"ProcessId":3,"CommandLine":"wsmp.exe run --service --state-dir C:\\b"}]"#;
        verify_output(rows, r"C:\a").expect("other accounts and state B");
        let rows = r#"[{"ProcessId":42,"CommandLine":"wsmp.exe run --service --state-dir C:\\a"}]"#;
        let error = verify_output(rows, r"C:\a")
            .expect_err("paused child survives")
            .to_string();
        assert!(error.contains("pid 42"), "{error}");
        verify_output("[]", r"C:\a").expect("no candidates");
        for output in ["", "access denied", "[", "null", "[{}]"] {
            assert!(verify_output(output, r"C:\a").is_err(), "{output}");
        }
    }

    #[test]
    fn uses_wsmp_name_unless_the_definition_runs_a_renamed_binary() {
        assert_eq!(program_name(None).expect("absent"), "wsmp.exe");
        for name in ["wsmp.exe", "relay's renamed.exe"] {
            let args = super::super::super::windows_task::arguments(
                &format!(r"C:\bin\{name}"),
                "c",
                "s",
                "l",
            );
            let xml = super::super::super::windows_task::render_xml("sid", &args, "C:\\");
            assert_eq!(program_name(Some(&xml)).expect("program"), name);
        }
        assert!(program_name(Some("unknown definition")).is_err());
    }
}
