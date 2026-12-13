//! A configured model endpoint: its address, auth, engine, models and last
//! probe.

use serde::{Deserialize, Serialize};

use crate::node::engine_facts;

use crate::wire::protocol::runtime_spec::RealtimeProfile;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EndpointConfig {
    pub slug: String,
    pub label: String,
    pub kind: EndpointKind,
    pub base_url: String,
    pub enabled: bool,
    /// When true, buffer chat-shaped JSON request bodies for this endpoint and
    /// inline trusted WMP media URLs as `data:` URLs before forwarding upstream.
    /// Off by default; opt in for local upstreams that cannot fetch remote URLs.
    #[serde(skip_serializing_if = "is_false")]
    pub expand_media: bool,
    /// The upstream engine, when declared by the recipe. llama.cpp and vLLM advertise
    /// `top_k` in the inventory only when declared explicitly.
    #[serde(default, skip_serializing_if = "is_auto_engine")]
    pub engine: EndpointEngine,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub realtime: Option<RealtimeProfile>,
    pub headers: Vec<HeaderEnvRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<EndpointAuthConfig>,
    pub models: Vec<ModelConfig>,
    pub last_probe: Option<ProbeSnapshot>,
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            slug: String::new(),
            label: String::new(),
            kind: EndpointKind::OpenAiCompatible,
            base_url: String::new(),
            enabled: true,
            expand_media: false,
            engine: EndpointEngine::Auto,
            realtime: None,
            headers: Vec::new(),
            auth: None,
            models: Vec::new(),
            last_probe: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointAuthConfig {
    pub mode: EndpointAuthMode,
    pub env: String,
}

fn is_auto_engine(engine: &EndpointEngine) -> bool {
    *engine == EndpointEngine::Auto
}

/// Declared upstream engine. `Auto` leaves the engine undeclared. Only an explicit
/// llama.cpp or vLLM advertises `top_k`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointEngine {
    #[default]
    Auto,
    Generic,
    #[serde(rename = "llama.cpp")]
    LlamaCpp,
    Vllm,
    Sglang,
    Ollama,
    LmStudio,
}

impl EndpointEngine {
    /// The engine kind this declaration names, or `None` for `auto`.
    pub fn declared_kind(self) -> Option<engine_facts::EngineKind> {
        use engine_facts::EngineKind;
        match self {
            Self::Auto => None,
            Self::Generic => Some(EngineKind::Generic),
            Self::LlamaCpp => Some(EngineKind::LlamaCpp),
            Self::Vllm => Some(EngineKind::Vllm),
            Self::Sglang => Some(EngineKind::Sglang),
            Self::Ollama => Some(EngineKind::Ollama),
            Self::LmStudio => Some(EngineKind::LmStudio),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointAuthMode {
    ApiKey,
    Bearer,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointKind {
    #[serde(rename = "openai-compatible")]
    #[default]
    OpenAiCompatible,
    #[serde(rename = "anthropic-compatible")]
    AnthropicCompatible,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderEnvRef {
    pub name: String,
    pub env: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModelConfig {
    pub slug: Option<String>,
    pub upstream_model_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSnapshot {
    pub status: ProbeStatus,
    pub models: Vec<String>,
    /// Static engine facts from the last probe (engine detection). Reported in
    /// the inventory and never part of the inventory digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<engine_facts::DetectedEngine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProbeStatus {
    Online,
    Offline,
}

pub(super) fn is_false(value: &bool) -> bool {
    !*value
}
