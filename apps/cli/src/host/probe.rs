//! OpenAI-compatible endpoint probing.

use std::time::Duration;

use anyhow::{Context, Result};
use serde::Deserialize;
use url::Url;

use crate::node::config::{EndpointConfig, ProbeStatus};

pub struct ProbeReport {
    pub status: ProbeStatus,
    pub discovered_model_ids: Vec<String>,
}

#[derive(Deserialize)]
struct ModelsResponse {
    data: Vec<ModelRow>,
}

#[derive(Deserialize)]
struct ModelRow {
    id: String,
}

pub fn probe_endpoint(endpoint: &EndpointConfig) -> ProbeReport {
    match discover_models(endpoint) {
        Ok(discovered_model_ids) => ProbeReport {
            status: ProbeStatus::Online,
            discovered_model_ids,
        },
        Err(_) => ProbeReport {
            status: ProbeStatus::Offline,
            discovered_model_ids: Vec::new(),
        },
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

fn discover_models(endpoint: &EndpointConfig) -> Result<Vec<String>> {
    let url = models_url(&endpoint.base_url)?;
    let agent: ureq::Agent = crate::tls::ureq_config_builder()?
        .timeout_global(Some(PROBE_TIMEOUT))
        .max_redirects(0)
        .build()
        .into();
    let request = agent.get(url.as_str()).header("Accept", "application/json");
    let mut response = with_endpoint_auth(request, endpoint)?
        .call()
        .with_context(|| format!("probing endpoint `{}`", endpoint.slug))?;
    let models = response
        .body_mut()
        .read_json::<ModelsResponse>()
        .with_context(|| format!("parsing model list from endpoint `{}`", endpoint.slug))?;
    Ok(models
        .data
        .into_iter()
        .map(|model| model.id)
        .filter(|id| !id.trim().is_empty())
        .collect())
}

/// `request` with the endpoint's header and auth credentials (node secrets).
pub(crate) fn with_endpoint_auth(
    mut request: ureq::RequestBuilder<ureq::typestate::WithoutBody>,
    endpoint: &EndpointConfig,
) -> Result<ureq::RequestBuilder<ureq::typestate::WithoutBody>> {
    for header in &endpoint.headers {
        let value = crate::node::secrets::credential(&header.env).with_context(|| {
            format!(
                "reading endpoint header `{}` from `{}`",
                header.name, header.env
            )
        })?;
        request = request.header(&header.name, &value);
    }
    if let Some(auth) = &endpoint.auth {
        let value = crate::node::secrets::credential(&auth.env)
            .with_context(|| format!("reading typed endpoint credential from `{}`", auth.env))?;
        request = match auth.mode {
            crate::node::config::EndpointAuthMode::ApiKey => request.header("x-api-key", &value),
            crate::node::config::EndpointAuthMode::Bearer => {
                request.header("authorization", &format!("Bearer {value}"))
            }
        };
    }
    Ok(request)
}

pub(crate) fn models_url(base_url: &str) -> Result<Url> {
    let mut base =
        Url::parse(base_url).with_context(|| format!("parsing endpoint URL `{base_url}`"))?;
    let path = base.path().trim_end_matches('/').to_string();
    if path.ends_with("/v1/models") || path.ends_with("/models") {
        return Ok(base);
    }
    let joined = if path.ends_with("/v1") {
        "models"
    } else {
        "v1/models"
    };
    if !base.path().ends_with('/') {
        let next = format!("{}/", base.path());
        base.set_path(&next);
    }
    base.join(joined)
        .with_context(|| format!("building model-list URL for `{base_url}`"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_model_url_from_base_v1() {
        assert_eq!(
            models_url("http://localhost:11434/v1")
                .expect("url")
                .as_str(),
            "http://localhost:11434/v1/models"
        );
    }
}
