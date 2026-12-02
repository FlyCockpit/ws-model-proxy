//! Help, completions, the service subcommands, status and hardware.

use crate::{cli, json_stdout};
use predicates::prelude::*;

#[test]
fn help_lists_ready_commands() {
    let tmp = tempfile::tempdir().unwrap();
    let config = tmp.path().join("config.json");
    cli(&config, tmp.path())
        .arg("--help")
        .assert()
        .success()
        .stdout(predicate::str::contains("login"))
        .stdout(predicate::str::contains("run"))
        .stdout(predicate::str::contains("status"))
        .stdout(predicate::str::contains("service"))
        .stdout(predicate::str::contains("recover"))
        .stdout(predicate::str::contains("logout"))
        .stdout(predicate::str::contains("endpoints").not())
        .stdout(predicate::str::contains("daemon").not());
}

#[test]
fn service_offers_restart_and_logs_and_no_env_file_commands() {
    let tmp = tempfile::tempdir().unwrap();
    let config = tmp.path().join("config.json");
    let state = tmp.path().join("state");
    cli(&config, &state)
        .args(["service", "--help"])
        .assert()
        .success()
        .stdout(predicate::str::contains("restart"))
        .stdout(predicate::str::contains("logs"))
        .stdout(predicate::str::contains("env-sync").not())
        .stdout(predicate::str::contains("env-path").not());
    cli(&config, &state)
        .args(["service", "env-sync"])
        .assert()
        .code(2);
}

#[test]
fn completions_generates_shell_script() {
    let tmp = tempfile::tempdir().unwrap();
    let config = tmp.path().join("config.json");
    cli(&config, tmp.path())
        .args(["completions", "bash"])
        .assert()
        .success()
        .stdout(predicate::str::contains("_wsmp"));
}

#[test]
fn status_reports_a_relay_that_is_not_running() {
    let tmp = tempfile::tempdir().unwrap();
    let config = tmp.path().join("config.json");
    let state = tmp.path().join("state");
    cli(&config, &state)
        .args(["status", "--json"])
        .assert()
        .success()
        .stdout(predicate::str::contains(r#""state":"not_running""#));
}

#[test]
fn hardware_reports_this_machine_as_json() {
    let tmp = tempfile::tempdir().unwrap();
    let config = tmp.path().join("config.json");
    let state = tmp.path().join("state");
    let mut cmd = cli(&config, &state);
    cmd.args(["hardware", "--json"]);
    let report = json_stdout(cmd);
    let detected = &report["detected"];
    assert!(
        ["cpu", "discrete", "unified"].contains(&detected["nodeKind"].as_str().unwrap_or("")),
        "{report}"
    );
    assert!(detected["gpus"].is_array(), "{report}");
    assert!(detected["notes"].is_array(), "{report}");
}

#[cfg(target_os = "linux")]
#[test]
fn service_status_checks_effective_binary_and_json_keeps_problem_under_service() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().expect("tempdir");
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).expect("bin");
    for (name, script) in [
        (
            "systemctl",
            "#!/bin/sh\ncase \"$*\" in\n *ExecStart*) if [ \"$FAKE_UNKNOWN\" = 1 ]; then echo 'ExecStart=unparsable'; else printf 'ExecStart={ path=%s ; argv[]=ignored run ; }\\n' \"$FAKE_SERVICE_BINARY\"; fi; echo LoadState=loaded;;\n *status*) echo manager-status;;\n *) echo LoadState=loaded; echo ActiveState=active;;\nesac\n",
        ),
        ("loginctl", "#!/bin/sh\necho Linger=yes\n"),
    ] {
        let path = bin.join(name);
        std::fs::write(&path, script).expect("fake manager");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).expect("mode");
    }
    let xdg = tmp.path().join("xdg");
    let units = xdg.join("systemd/user");
    std::fs::create_dir_all(&units).expect("units");
    std::fs::write(
        units.join("wsmp.service"),
        "ExecStart=/different/unit/path run\n",
    )
    .expect("unit");
    let config = tmp.path().join("config.json");
    let state = tmp.path().join("state");
    let nonexec = tmp.path().join("not executable");
    std::fs::write(&nonexec, "fake").expect("file");
    std::fs::set_permissions(&nonexec, std::fs::Permissions::from_mode(0o600)).expect("mode");
    let command = |path: &std::path::Path| {
        let mut cmd = cli(&config, &state);
        cmd.env("PATH", &bin)
            .env("XDG_CONFIG_HOME", &xdg)
            .env("FAKE_SERVICE_BINARY", path)
            .env("FAKE_UNKNOWN", "0");
        cmd
    };
    for path in [
        tmp.path().join("missing"),
        nonexec,
        tmp.path().to_path_buf(),
    ] {
        command(&path)
            .args(["service", "status"])
            .assert()
            .failure()
            .stdout(predicate::str::contains("manager-status"))
            .stderr(predicate::str::contains("problem: the service binary"))
            .stderr(predicate::str::contains("missing (or not executable)"));
        let mut cmd = command(&path);
        cmd.args(["status", "--json"]);
        let json = json_stdout(cmd);
        assert_eq!(json["service"]["binary"], path.to_string_lossy().as_ref());
        assert!(
            json["service"]["problem"]
                .as_str()
                .expect("problem")
                .contains("missing (or not executable)")
        );
        assert!(json.get("binary").is_none());
        assert!(json.get("problem").is_none());
    }
    command(&bin.join("systemctl"))
        .args(["service", "status"])
        .assert()
        .success();
    command(&tmp.path().join("missing"))
        .env("FAKE_UNKNOWN", "1")
        .args(["service", "status"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("binary is unknown"))
        .stderr(predicate::str::contains("missing (or not executable)").not());
}
