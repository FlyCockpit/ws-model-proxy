//! The update channel's admission policy, independent of the current relay.

use crate::relay::sessions::OutboundFrame;
use crate::wire::protocol::NodeFrame;
use crate::wire::protocol::frames::HelloAccess;

#[derive(Default)]
pub(in crate::relay::daemon) struct SessionAccess {
    access: Option<HelloAccess>,
    server_protocol_version: Option<String>,
    warned: bool,
}

impl SessionAccess {
    /// Called only after the hello acknowledgement passes frame validation.
    pub(in crate::relay::daemon) fn from_hello(
        access: Option<HelloAccess>,
        server_protocol_version: Option<String>,
    ) -> Self {
        Self {
            access,
            server_protocol_version,
            warned: false,
        }
    }

    pub(in crate::relay::daemon) fn is_update_only(&self) -> bool {
        self.access == Some(HelloAccess::UpdateOnly)
    }

    pub(in crate::relay::daemon) fn server_protocol_version(&self) -> Option<&str> {
        self.server_protocol_version.as_deref()
    }

    /// Check the type before decoding the full frame: unknown future work and
    /// malformed work must not reach dispatch or produce work-specific replies.
    pub(in crate::relay::daemon) fn refuse_text(&mut self, text: &str) -> bool {
        if !self.is_update_only() {
            return false;
        }
        let value = serde_json::from_str::<serde_json::Value>(text).ok();
        let kind = value.as_ref().and_then(|value| value.get("type")?.as_str());
        if matches!(
            kind,
            Some(
                "hello.challenge"
                    | "hello.ok"
                    | "protocol.error"
                    | "heartbeat.pong"
                    | "trust.lower"
                    | "agent.update"
                    | "agent.update.ack"
            )
        ) {
            return false;
        }
        self.refuse_work();
        true
    }

    /// The update channel has no binary frames.
    pub(in crate::relay::daemon) fn refuse_binary(&mut self) -> bool {
        if !self.is_update_only() {
            return false;
        }
        self.refuse_work();
        true
    }

    fn refuse_work(&mut self) {
        if !self.warned {
            tracing::warn!(
                "refusing relay work in an update-only session; update this node from Nodes > Update or run `wsmp update`"
            );
            self.warned = true;
        }
    }

    /// Also covers frames held before hello.ok and output from an older session.
    pub(in crate::relay::daemon) fn filter_outbound(&self, frames: &mut Vec<OutboundFrame>) {
        if self.is_update_only() {
            frames.retain(|frame| {
                matches!(
                    frame,
                    OutboundFrame::Control(
                        NodeFrame::Heartbeat { .. }
                            | NodeFrame::NodeState { .. }
                            | NodeFrame::AgentUpdateProgress { .. }
                    )
                )
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_frozen_update_frames_pass_the_inbound_gate() {
        let mut access =
            SessionAccess::from_hello(Some(HelloAccess::UpdateOnly), Some("5.0".into()));
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        for entry in
            std::fs::read_dir(root.join("relay-4.0/frames/server-to-node")).expect("fixtures")
        {
            let path = entry.expect("entry").path();
            let text = std::fs::read_to_string(path).expect("fixture");
            let value: serde_json::Value = serde_json::from_str(&text).expect("json");
            let allowed = matches!(
                value["type"].as_str(),
                Some(
                    "hello.challenge"
                        | "hello.ok"
                        | "protocol.error"
                        | "heartbeat.pong"
                        | "trust.lower"
                        | "agent.update"
                        | "agent.update.ack"
                )
            );
            assert_eq!(access.refuse_text(&text), !allowed, "{}", value["type"]);
        }
        for text in [
            r#"{"type":"future.work"}"#,
            r#"{"type":"exec.start","command":null}"#,
            "{",
            "null",
        ] {
            assert!(access.refuse_text(text));
        }
        assert!(access.refuse_binary());
        assert!(access.warned);
        let mut full = SessionAccess::default();
        assert!(!full.refuse_text("{}"));
        assert!(!full.refuse_binary());
        assert!(!full.warned);
    }

    #[test]
    fn only_update_channel_node_frames_pass_the_outbound_gate() {
        let access = SessionAccess::from_hello(Some(HelloAccess::UpdateOnly), Some("5.0".into()));
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/relay-4.0/frames/node-to-server");
        for entry in std::fs::read_dir(root).expect("fixtures") {
            let frame: NodeFrame = serde_json::from_str(
                &std::fs::read_to_string(entry.expect("entry").path()).expect("fixture"),
            )
            .expect("frame");
            let allowed = matches!(
                frame,
                NodeFrame::Heartbeat { .. }
                    | NodeFrame::NodeState { .. }
                    | NodeFrame::AgentUpdateProgress { .. }
            );
            let mut full_frames = vec![OutboundFrame::Control(frame.clone())];
            SessionAccess::default().filter_outbound(&mut full_frames);
            assert_eq!(full_frames.len(), 1, "full access preserves every frame");
            let mut frames = vec![OutboundFrame::Control(frame)];
            access.filter_outbound(&mut frames);
            assert_eq!(frames.len(), usize::from(allowed));
        }
        let mut frames = vec![OutboundFrame::Binary(
            crate::wire::protocol::NodeBinaryMetadata::FileData {
                op_id: "op1".into(),
            },
            vec![1],
        )];
        access.filter_outbound(&mut frames);
        assert!(frames.is_empty());
    }
}
