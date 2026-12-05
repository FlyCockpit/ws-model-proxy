//! `wsmp status`: whether the relay runs here and how its connection stands.
//!
//! The relay's state comes from the running relay over its same-user control
//! socket, never from a PID file. The runtimes and instances come from the
//! node's own files (as `wsmp runtime list` reads them), whether or not the
//! relay runs.

use anyhow::Result;
use serde::Serialize;

use crate::app::output;
use crate::display_escape::escape_single_line;
use crate::node::config::Config;
use crate::process::control::{self, ControlCommand};
use crate::services::runtimes::local::{self, LocalView, word};

#[derive(Debug, clap::Args)]
pub struct Args {
    /// Emit a stable JSON status object.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NotRunning<'a> {
    ok: bool,
    state: &'a str,
    message: String,
}

pub fn run(args: &Args) -> Result<()> {
    let mut response = match control::request(ControlCommand::Status) {
        Ok(response) => response,
        Err(error) => serde_json::to_value(NotRunning {
            ok: false,
            state: "not_running",
            message: format!("{error:#}"),
        })?,
    };
    let view = match Config::load() {
        Ok(config) => Some(local::load(&config, false)),
        Err(error) => {
            output::diagnostic(format!("warning: runtimes not shown: {error:#}"))?;
            None
        }
    };
    if let (Some(view), Some(object)) = (&view, response.as_object_mut()) {
        object.insert("definitions".into(), view.definitions.into());
        object.insert("runtimes".into(), serde_json::to_value(&view.runtimes)?);
        object.insert("instances".into(), serde_json::to_value(&view.instances)?);
        if !view.warnings.is_empty() {
            object.insert("warnings".into(), serde_json::to_value(&view.warnings)?);
        }
    }
    let service = service_check();
    if let (Some(service), Some(object)) = (&service, response.as_object_mut()) {
        object.insert("service".into(), serde_json::to_value(service)?);
    }
    if args.json {
        return output::json(&response);
    }
    let mut lines = format_status(&response);
    if let Some(service) = &service {
        lines.extend(format_service(service));
    }
    if let Some(view) = &view {
        lines.extend(format_local(view));
    }
    for line in lines {
        output::line(line)?;
    }
    Ok(())
}

/// The installed relay service, as `wsmp status` reports it (Linux: a
/// systemd user unit, which needs lingering to run without a login).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct ServiceCheck {
    manager: &'static str,
    /// `loginctl`'s `Linger`; null when it could not say.
    linger: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    binary: Option<String>,
    problem: Option<String>,
}

fn service_check() -> Option<ServiceCheck> {
    let check = crate::host::service::binary::inspect();
    if !check.installed {
        return None;
    }
    #[cfg(target_os = "linux")]
    let (manager, linger, warning) = {
        use crate::app::commands::setup::service;
        let linger = service::linger_on();
        (
            "systemd-user",
            linger,
            service::linger_status_warning(linger, &service::login_account()),
        )
    };
    #[cfg(target_os = "macos")]
    let (manager, linger, warning) = ("launchd", None, None);
    #[cfg(windows)]
    let (manager, linger, warning) = ("task-scheduler", None, None);
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let (manager, linger, warning) = ("unknown", None, None);
    Some(ServiceCheck {
        manager,
        linger,
        warning,
        binary: check.binary,
        problem: check.problem,
    })
}

fn format_service(service: &ServiceCheck) -> Vec<String> {
    let mut lines = vec![if service.manager == "systemd-user" {
        format!(
            "service: {} (linger {})",
            service.manager,
            match service.linger {
                Some(true) => "on",
                Some(false) => "off",
                None => "unknown",
            }
        )
    } else {
        format!("service: {}", service.manager)
    }];
    if let Some(binary) = &service.binary {
        lines.push(format!("binary: `{binary}`"));
    }
    if let Some(problem) = &service.problem {
        lines.push(format!("problem: {problem}"));
    }
    if let Some(warning) = &service.warning {
        lines.push(format!("warning: {warning}"));
    }
    lines
}

fn field<'a>(response: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    response.get(key).and_then(serde_json::Value::as_str)
}

fn format_status(response: &serde_json::Value) -> Vec<String> {
    let mut lines = vec![format!(
        "relay: {}",
        match field(response, "state") {
            Some("not_running") => "not running",
            Some(state) => state,
            None => "unknown",
        }
    )];
    if let Some(connection) = field(response, "connection") {
        if field(response, "access") == Some("update_only") {
            let server = field(response, "serverProtocolVersion").unwrap_or("unknown");
            let node = field(response, "protocolVersion").unwrap_or("unknown");
            lines.push(format!(
                "connection: {connection}, update only (the server speaks relay {}; this wsmp speaks {}). Update this node from the dashboard (Nodes > Update) or run `wsmp update`.",
                escape_single_line(server), escape_single_line(node)
            ));
        } else {
            lines.push(format!("connection: {connection}"));
        }
    }
    if let Some(node) = field(response, "node") {
        lines.push(format!("node: `{node}`"));
    }
    if let Some(trust) = field(response, "trust") {
        lines.push(format!("trust: {trust}"));
    }
    if let Some(message) = field(response, "message") {
        lines.push(format!("detail: {message}"));
    }
    lines
}

/// One line per runtime and per instance rank, as recorded.
fn format_local(view: &LocalView) -> Vec<String> {
    let mut lines = Vec::new();
    if view.runtimes.is_empty() {
        lines.push(format!("runtimes: none ({} definitions)", view.definitions));
    } else {
        lines.push(format!("runtimes ({} definitions):", view.definitions));
        for row in &view.runtimes {
            let mut line = format!("  {}  {}", escape_single_line(&row.slug), word(&row.kind));
            if let Some(base_url) = &row.base_url {
                line.push_str(&format!("  {}", escape_single_line(base_url)));
            }
            if !row.models.is_empty() {
                line.push_str(&format!(
                    "  {}",
                    crate::app::commands::operate::runtime::models_text(&row.models)
                ));
            }
            lines.push(line);
        }
    }
    if view.instances.is_empty() {
        lines.push("instances: none".to_string());
    } else {
        lines.push("instances:".to_string());
        for row in &view.instances {
            lines.push(format!(
                "  {} r{}  {}  {}  port {}",
                escape_single_line(&row.handle),
                row.rank,
                row.runtime
                    .as_deref()
                    .map_or_else(|| "(runtime not held)".to_string(), escape_single_line),
                word(&row.phase),
                row.port
            ));
        }
    }
    for warning in &view.warnings {
        lines.push(format!("warning: {}", escape_single_line(warning)));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_json_adds_binary_and_problem_on_every_manager() {
        for manager in ["systemd-user", "launchd", "task-scheduler"] {
            let check = ServiceCheck {
                manager,
                linger: None,
                warning: None,
                binary: Some("/missing/wsmp".into()),
                problem: Some("the service binary is missing".into()),
            };
            let json = serde_json::to_value(&check).expect("json");
            assert_eq!(json["manager"], manager);
            assert!(json["linger"].is_null());
            assert_eq!(json["binary"], "/missing/wsmp");
            assert_eq!(json["problem"], "the service binary is missing");
            assert!(
                format_service(&check)
                    .iter()
                    .any(|line| line.starts_with("problem: "))
            );
        }
    }

    #[test]
    fn status_lines_follow_the_control_response() {
        let response = serde_json::json!({
            "ok": true,
            "state": "running",
            "connection": "connected",
            "node": "spark-1",
            "trust": "full",
        });
        assert_eq!(
            format_status(&response),
            [
                "relay: running",
                "connection: connected",
                "node: `spark-1`",
                "trust: full",
            ]
        );
    }

    #[test]
    fn update_only_status_explains_the_mode_and_next_step() {
        let response = serde_json::json!({
            "ok": true, "state": "running", "connection": "connected",
            "access": "update_only", "serverProtocolVersion": "5.0", "protocolVersion": "4.0",
        });
        assert_eq!(
            format_status(&response),
            [
                "relay: running",
                "connection: connected, update only (the server speaks relay 5.0; this wsmp speaks 4.0). Update this node from the dashboard (Nodes > Update) or run `wsmp update`.",
            ]
        );
        let mut injected = response;
        injected["serverProtocolVersion"] = "5.0\nforged line".into();
        assert!(
            format_status(&injected)
                .iter()
                .all(|line| !line.contains('\n'))
        );
    }

    #[test]
    fn a_user_service_without_linger_is_flagged() {
        let off = ServiceCheck {
            manager: "systemd-user",
            binary: None,
            problem: None,
            linger: Some(false),
            warning: crate::app::commands::setup::service::linger_status_warning(
                Some(false),
                "alice",
            ),
        };
        let lines = format_service(&off);
        assert_eq!(lines[0], "service: systemd-user (linger off)");
        assert!(
            lines[1].starts_with("warning: systemd lingering is off for `alice`")
                && lines[1].contains("`loginctl enable-linger alice`"),
            "{lines:?}"
        );
        assert_eq!(
            serde_json::to_value(&off).expect("json")["linger"],
            serde_json::json!(false)
        );
        let on = ServiceCheck {
            manager: "systemd-user",
            binary: None,
            problem: None,
            linger: Some(true),
            warning: crate::app::commands::setup::service::linger_status_warning(
                Some(true),
                "alice",
            ),
        };
        assert_eq!(format_service(&on), ["service: systemd-user (linger on)"]);
        assert!(
            serde_json::to_value(&on)
                .expect("json")
                .get("warning")
                .is_none()
        );
        let unknown = format_service(&ServiceCheck {
            manager: "systemd-user",
            binary: None,
            problem: None,
            linger: None,
            warning: crate::app::commands::setup::service::linger_status_warning(None, "alice"),
        });
        assert_eq!(unknown[0], "service: systemd-user (linger unknown)");
        assert_eq!(unknown.len(), 2);
    }
}
