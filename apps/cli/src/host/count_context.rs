//! Engine tokenize for Chat Completions (`count_context`).
//!
//! The live operation POSTs the request's messages to the configured tokenizer.
//! Only the count is returned. Token pieces and rendered prompts are discarded.

use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde_json::{Map, Value, json};

use crate::host::engine::{self, read_decoded_body};
use crate::node::config::EndpointConfig;
use crate::node::engine_facts::CountContextMethod;

/// Largest tokenize JSON body. A near-ceiling count can return a long `tokens`
/// array; only the length is kept.
const TOKENIZE_BODY_LIMIT: u64 = 8 * 1024 * 1024;
/// Bound the live count request body.
pub const COUNT_CONTEXT_MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// Same ceiling as the server `context.count.result` / `countCeiling` schemas.
pub const TOKEN_COUNT_MAX: u64 = 1_000_000_000_000;

const LLAMA_INPUT_TOKEN_ROUTES: [&str; 2] = [
    "v1/chat/completions/input_tokens",
    "chat/completions/input_tokens",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CountContextOutcome {
    pub tokens: u64,
    pub method: CountContextMethod,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountContextErrorKind {
    Unsupported,
    InvalidInput,
    Upstream4xx,
    Upstream5xx,
    Transport,
    Timeout,
    TooLarge,
}

impl CountContextErrorKind {
    pub fn relay_failure(self) -> crate::wire::protocol::RelayFailure {
        use crate::wire::protocol::RelayFailure;
        match self {
            Self::Unsupported => RelayFailure::UnsupportedCapability,
            Self::InvalidInput => RelayFailure::ProtocolError,
            Self::Upstream4xx => RelayFailure::Upstream4xx,
            Self::Upstream5xx => RelayFailure::Upstream5xx,
            Self::Transport => RelayFailure::Transport,
            Self::Timeout => RelayFailure::Timeout,
            Self::TooLarge => RelayFailure::RequestTooLarge,
        }
    }
}

#[derive(Debug)]
pub struct CountContextError {
    pub kind: CountContextErrorKind,
    pub message: String,
}

impl CountContextError {
    fn new(kind: CountContextErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

/// Count one Chat Completions body. `messages` must be a JSON array.
pub fn count_chat(
    endpoint: &EndpointConfig,
    model: &str,
    body: &Value,
    method: Option<CountContextMethod>,
    adapter_count_route: Option<&str>,
    timeout: Duration,
) -> std::result::Result<CountContextOutcome, CountContextError> {
    let messages = body
        .get("messages")
        .filter(|value| value.is_array())
        .cloned()
        .ok_or_else(|| {
            CountContextError::new(
                CountContextErrorKind::InvalidInput,
                "count_context body has no messages array",
            )
        })?;
    let Some(method) = method else {
        return Err(CountContextError::new(
            CountContextErrorKind::Unsupported,
            "this engine has no tokenize route",
        ));
    };
    let deadline = Instant::now() + timeout;
    let tokens = match method {
        CountContextMethod::VllmTokenize => {
            let payload =
                chat_count_payload(model, &messages, body, &["tools", "chat_template_kwargs"]);
            let response = post_counted_until(endpoint, "tokenize", &payload, deadline)?;
            parse_required_count(&response, "vLLM /tokenize returned no count")?
        }
        CountContextMethod::TgiChatTokenize => {
            let payload = chat_count_payload(model, &messages, body, &["tools"]);
            let response = post_counted_until(endpoint, "chat_tokenize", &payload, deadline)?;
            parse_required_count(&response, "TGI /chat_tokenize returned no count")?
        }
        CountContextMethod::LlamaInputTokens => {
            let payload = chat_count_payload(
                model,
                &messages,
                body,
                &["tools", "tool_choice", "chat_template_kwargs"],
            );
            llama_input_tokens_count(endpoint, &payload, deadline)?
        }
        CountContextMethod::LlamaApplyTemplate => {
            let payload = chat_count_payload(
                model,
                &messages,
                body,
                &["tools", "tool_choice", "chat_template_kwargs"],
            );
            let applied = post_counted_until(endpoint, "apply-template", &payload, deadline)?;
            let prompt = parse_applied_prompt(&applied).ok_or_else(|| {
                CountContextError::new(
                    CountContextErrorKind::Unsupported,
                    "llama.cpp /apply-template returned no prompt",
                )
            })?;
            let tokenize = llama_tokenize_body(Some(model), prompt);
            let response = post_counted_until(endpoint, "tokenize", &tokenize, deadline)?;
            parse_required_count(&response, "llama.cpp /tokenize returned no count")?
        }
        CountContextMethod::AdapterCount => {
            let route = adapter_count_route.ok_or_else(|| {
                CountContextError::new(
                    CountContextErrorKind::Unsupported,
                    "this adapter has no count route",
                )
            })?;
            let payload = chat_count_payload(
                model,
                &messages,
                body,
                &["tools", "tool_choice", "chat_template_kwargs"],
            );
            let response = post_counted_until(endpoint, route, &payload, deadline)?;
            parse_required_count(&response, "adapter count route returned no count")?
        }
    };
    let tokens = accept_count(tokens, &messages)?;
    Ok(CountContextOutcome { tokens, method })
}

fn chat_count_payload(model: &str, messages: &Value, body: &Value, keys: &[&str]) -> Value {
    let mut map = Map::new();
    map.insert("model".to_string(), json!(model));
    map.insert("messages".to_string(), messages.clone());
    if let Some(src) = body.as_object() {
        for key in keys {
            if let Some(value) = src.get(*key) {
                map.insert((*key).to_string(), value.clone());
            }
        }
    }
    Value::Object(map)
}

fn llama_tokenize_body(model: Option<&str>, prompt: String) -> Value {
    let mut map = Map::new();
    map.insert("content".to_string(), json!(prompt));
    map.insert("add_special".to_string(), json!(true));
    if let Some(model) = model {
        map.insert("model".to_string(), json!(model));
    }
    Value::Object(map)
}

fn llama_input_tokens_count(
    endpoint: &EndpointConfig,
    payload: &Value,
    deadline: Instant,
) -> std::result::Result<u64, CountContextError> {
    let mut last_error = None;
    for route in LLAMA_INPUT_TOKEN_ROUTES {
        match post_counted_until(endpoint, route, payload, deadline) {
            Ok(response) => {
                return parse_required_count(
                    &response,
                    "llama.cpp /input_tokens returned no count",
                );
            }
            Err(error)
                if matches!(
                    error.kind,
                    CountContextErrorKind::Upstream4xx | CountContextErrorKind::Unsupported
                ) =>
            {
                last_error = Some(error);
            }
            Err(error) => return Err(error),
        }
    }
    match last_error {
        Some(error) => Err(error),
        None => Err(CountContextError::new(
            CountContextErrorKind::Unsupported,
            "llama.cpp /input_tokens returned no count",
        )),
    }
}

fn parse_required_count(
    body: &str,
    message: &'static str,
) -> std::result::Result<u64, CountContextError> {
    parse_token_count(body)
        .ok_or_else(|| CountContextError::new(CountContextErrorKind::Unsupported, message))
}

fn accept_count(tokens: u64, messages: &Value) -> std::result::Result<u64, CountContextError> {
    if tokens > TOKEN_COUNT_MAX {
        return Err(CountContextError::new(
            CountContextErrorKind::Unsupported,
            "tokenize returned a count above the protocol limit",
        ));
    }
    let empty = messages.as_array().is_none_or(|rows| rows.is_empty());
    if tokens == 0 && !empty {
        return Err(CountContextError::new(
            CountContextErrorKind::Unsupported,
            "tokenize returned 0 for a non-empty messages array",
        ));
    }
    Ok(tokens)
}

/// Integer token count from a tokenize JSON body. Token strings are ignored.
/// An explicit `count` (then `input_tokens`) wins over `tokens.len()`.
pub fn parse_token_count(body: &str) -> Option<u64> {
    let value: Value = serde_json::from_str(body).ok()?;
    count_from_value(&value)
}

fn count_from_value(value: &Value) -> Option<u64> {
    as_count(value.get("count"))
        .or_else(|| as_count(value.get("input_tokens")))
        .or_else(|| {
            value
                .get("tokenize_response")
                .and_then(Value::as_array)
                .map(|tokens| tokens.len() as u64)
        })
        .or_else(|| tokens_len(value.get("tokens")))
}

fn as_count(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    let count = if let Some(count) = value.as_u64() {
        count
    } else {
        let count = value.as_i64()?;
        if count < 0 {
            return None;
        }
        count as u64
    };
    (count <= TOKEN_COUNT_MAX).then_some(count)
}

fn tokens_len(value: Option<&Value>) -> Option<u64> {
    Some(value?.as_array()?.len() as u64)
}

fn parse_applied_prompt(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    value
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn post_counted_until(
    endpoint: &EndpointConfig,
    route: &str,
    body: &Value,
    deadline: Instant,
) -> std::result::Result<String, CountContextError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(CountContextError::new(
            CountContextErrorKind::Timeout,
            format!("posting `{route}` timed out"),
        ));
    }
    let agent = engine::http_agent(remaining).map_err(|error| classify_post_error(error, route))?;
    post_json_route(&agent, endpoint, route, body, TOKENIZE_BODY_LIMIT)
        .map_err(|error| classify_post_error(error, route))
}

fn classify_post_error(error: anyhow::Error, route: &str) -> CountContextError {
    let message = format!("posting `{route}` failed");
    let kind = error.chain().find_map(|cause| {
        let err = cause.downcast_ref::<ureq::Error>()?;
        match err {
            ureq::Error::StatusCode(400..=499) => Some(CountContextErrorKind::Upstream4xx),
            ureq::Error::StatusCode(500..=599) => Some(CountContextErrorKind::Upstream5xx),
            ureq::Error::Timeout(_) => Some(CountContextErrorKind::Timeout),
            _ => None,
        }
    });
    let kind = kind.unwrap_or_else(|| {
        let text = format!("{error:#}").to_ascii_lowercase();
        if text.contains("timed out") || text.contains("timeout") {
            CountContextErrorKind::Timeout
        } else if text.contains("exceeds") {
            CountContextErrorKind::TooLarge
        } else {
            CountContextErrorKind::Transport
        }
    });
    CountContextError::new(kind, message)
}

pub(crate) fn post_json_route(
    agent: &ureq::Agent,
    endpoint: &EndpointConfig,
    route: &str,
    body: &Value,
    limit: u64,
) -> Result<String> {
    let url = engine::route_url(&endpoint.base_url, route)?;
    let mut request = agent
        .post(url.as_str())
        .header("content-type", "application/json")
        .header("accept", "application/json");
    for (name, value) in engine::endpoint_header_pairs(endpoint)? {
        request = request.header(&name, &value);
    }
    let mut response = request
        .send_json(body)
        .with_context(|| format!("posting `{route}` to endpoint `{}`", endpoint.slug))?;
    read_decoded_body(response.body_mut(), limit)
        .with_context(|| format!("reading `{route}` from endpoint `{}`", endpoint.slug))
}

/// Parse a `count_context` request body. The integer count is the only kept fact.
pub fn parse_count_context_body(bytes: &[u8]) -> std::result::Result<Value, CountContextError> {
    if bytes.len() > COUNT_CONTEXT_MAX_BODY_BYTES {
        return Err(CountContextError::new(
            CountContextErrorKind::TooLarge,
            "count_context body exceeds its size limit",
        ));
    }
    serde_json::from_slice(bytes).map_err(|_| {
        CountContextError::new(
            CountContextErrorKind::InvalidInput,
            "count_context body is not JSON",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const VLLM: &str = include_str!("../../tests/fixtures/engines/vllm-tokenize.json");
    const TGI: &str = include_str!("../../tests/fixtures/engines/tgi-chat-tokenize.json");
    const LLAMA_TEMPLATE: &str =
        include_str!("../../tests/fixtures/engines/llama-apply-template.json");
    const LLAMA_TOKENS: &str = include_str!("../../tests/fixtures/engines/llama-tokenize.json");
    const LLAMA_INPUT: &str = include_str!("../../tests/fixtures/engines/llama-input-tokens.json");

    #[test]
    fn fixtures_carry_no_prompt_text() {
        for body in [VLLM, TGI, LLAMA_TEMPLATE, LLAMA_TOKENS, LLAMA_INPUT] {
            let lower = body.to_ascii_lowercase();
            assert!(!lower.contains("user prompt"));
            assert!(!lower.contains("tell me"));
            assert!(!lower.contains("hello, "));
        }
        assert!(parse_applied_prompt(LLAMA_TEMPLATE).is_some());
    }

    #[test]
    fn parses_each_engine_count_without_keeping_tokens() {
        assert_eq!(parse_token_count(VLLM), Some(12));
        assert_eq!(parse_token_count(TGI), Some(8));
        assert_eq!(parse_token_count(LLAMA_TOKENS), Some(4));
        assert_eq!(parse_token_count(LLAMA_INPUT), Some(6));
        assert_eq!(
            parse_token_count(r#"{"count":5,"tokens":[1,2,3]}"#),
            Some(5)
        );
        assert_eq!(parse_token_count(r#"{"tokens":[]}"#), Some(0));
        assert_eq!(parse_token_count("{}"), None);
        assert!(parse_token_count(r#"{"tokenize_response":{"count":3}}"#).is_none());
        assert!(parse_token_count(r#"{"tokenize_response":{"tokens":[1,2]}}"#).is_none());
    }

    #[test]
    fn zero_on_non_empty_messages_is_unsupported() {
        let messages = json!([{"role":"user","content":"a"}]);
        assert!(accept_count(0, &messages).is_err());
        assert_eq!(accept_count(3, &messages).unwrap(), 3);
        assert_eq!(accept_count(0, &json!([])).unwrap(), 0);
        assert!(accept_count(TOKEN_COUNT_MAX + 1, &messages).is_err());
        assert_eq!(
            as_count(Some(&json!(TOKEN_COUNT_MAX))),
            Some(TOKEN_COUNT_MAX)
        );
        assert_eq!(as_count(Some(&json!(TOKEN_COUNT_MAX + 1))), None);
    }

    #[test]
    fn chat_payload_forwards_only_requested_keys_and_model() {
        let body = json!({
            "messages": [{"role":"user","content":"a"}],
            "tools": [{"type":"function"}],
            "tool_choice": "auto",
            "chat_template_kwargs": {"enable_thinking": true},
            "foo": 1
        });
        let payload = chat_count_payload(
            "m",
            &body["messages"],
            &body,
            &["tools", "chat_template_kwargs"],
        );
        assert_eq!(payload["model"], "m");
        assert!(payload.get("tools").is_some());
        assert!(payload.get("chat_template_kwargs").is_some());
        assert!(payload.get("tool_choice").is_none());
        assert!(payload.get("foo").is_none());
    }

    #[test]
    fn llama_tokenize_fallback_sets_add_special_and_model() {
        let body = llama_tokenize_body(Some("m"), "<s>".to_string());
        assert_eq!(body["add_special"], true);
        assert_eq!(body["model"], "m");
        assert_eq!(body["content"], "<s>");
    }

    #[test]
    fn over_limit_body_is_too_large() {
        let error = anyhow::anyhow!("the decoded response body exceeds 8 bytes");
        let classified = classify_post_error(error, "tokenize");
        assert_eq!(classified.kind, CountContextErrorKind::TooLarge);
    }
}
