//! Process-wide TLS setup.
//!
//! Every outbound TLS client in `wsmp` — `reqwest` (`rustls-no-provider`),
//! `ureq` (`rustls-no-provider`) and `tungstenite` (`rustls-tls-native-roots`)
//! — uses one process-wide rustls crypto provider: non-FIPS `aws-lc-rs` with
//! `prefer-post-quantum`, which offers hybrid `X25519MLKEM768` (`0x11ec`)
//! first and classical groups (`X25519`, `secp256r1`, `secp384r1`) after it.
//! `X25519` is pinned second: rustls 0.23.49's default key-share selector
//! sends the first classical group in the provider's preference order as the
//! classical fallback share when it is not a component of the hybrid share,
//! and upstream orders `secp384r1` before `X25519`. Pinning the second
//! position keeps the fallback share `X25519` (extractable for free from the
//! hybrid share) for every client, including `reqwest`/`ureq`, which build
//! their rustls configs internally from this provider.
//!
//! `main` installs the provider at startup, and every client builder helper
//! here calls [`install_crypto_provider`] before constructing a client so
//! library callers and tests cannot bypass installation or fall back silently
//! to another provider.
//!
//! WebSocket `wss` connections share one per-process native-root
//! [`rustls::ClientConfig`] ([`native_roots_client_config`]) with session
//! resumption disabled.

use std::sync::{Arc, Mutex, OnceLock, PoisonError};

static INSTALLED_PROVIDER: OnceLock<Result<Arc<rustls::crypto::CryptoProvider>, String>> =
    OnceLock::new();

/// Install rustls's non-FIPS `aws-lc-rs` provider (with `prefer-post-quantum`
/// so `X25519MLKEM768` is offered first) as the process-wide default.
///
/// Safe to call more than once: subsequent calls reuse the provider installed
/// by the first call. Refuses with an error (no silent fallback) if a foreign
/// provider was already installed before this function ran, if FIPS mode is
/// active, or if `X25519MLKEM768` is not the first key-exchange group.
pub fn install_crypto_provider() -> anyhow::Result<()> {
    installed_provider().map(|_| ())
}

fn installed_provider() -> anyhow::Result<Arc<rustls::crypto::CryptoProvider>> {
    let result = INSTALLED_PROVIDER.get_or_init(|| {
        let mut provider = rustls::crypto::aws_lc_rs::default_provider();
        // Pin X25519 second, right after the hybrid group. Selector choice
        // keys off the first non-post-quantum position, and upstream puts
        // secp384r1 there; this keeps the classical fallback key share
        // X25519, matching the documented preference order above.
        if let Some(index) = provider
            .kx_groups
            .iter()
            .position(|group| group.name() == rustls::NamedGroup::X25519)
        {
            let x25519 = provider.kx_groups.remove(index);
            provider.kx_groups.insert(1, x25519);
        }
        if provider.fips() {
            return Err("refusing FIPS rustls crypto provider".to_string());
        }
        if provider.kx_groups.first().map(|group| group.name())
            != Some(rustls::NamedGroup::X25519MLKEM768)
        {
            return Err(
                "rustls aws-lc-rs provider does not offer X25519MLKEM768 first (enable prefer-post-quantum)"
                    .to_string(),
            );
        }
        if provider.install_default().is_err() {
            return Err(
                "a different rustls crypto provider was already installed before wsmp initialized TLS"
                    .to_string(),
            );
        }
        rustls::crypto::CryptoProvider::get_default()
            .cloned()
            .ok_or_else(|| {
                "rustls default crypto provider missing immediately after install".to_string()
            })
    });
    match result {
        Ok(provider) => Ok(Arc::clone(provider)),
        Err(message) => anyhow::bail!("{message}"),
    }
}

/// Build a `reqwest::ClientBuilder` after ensuring the process-wide hybrid
/// `aws-lc-rs` rustls crypto provider is installed.
pub fn reqwest_client_builder() -> anyhow::Result<reqwest::ClientBuilder> {
    install_crypto_provider()?;
    Ok(reqwest::Client::builder())
}

/// Build a `ureq` agent configuration builder after ensuring the process-wide
/// hybrid `aws-lc-rs` rustls crypto provider is installed.
pub fn ureq_config_builder()
-> anyhow::Result<ureq::config::ConfigBuilder<ureq::typestate::AgentScope>> {
    install_crypto_provider()?;
    Ok(ureq::Agent::config_builder())
}

/// The WebSocket connector for `tungstenite`: for `wss` (`tls == true`), the
/// shared per-process native-roots rustls configuration; for `ws`, `None`.
pub fn ws_connector(tls: bool) -> std::io::Result<Option<tungstenite::Connector>> {
    if !tls {
        return Ok(None);
    }
    native_roots_client_config().map(|config| Some(tungstenite::Connector::Rustls(config)))
}

/// The rustls client configuration used for `wss` connections (the installed
/// hybrid `aws-lc-rs` provider and the system's root certificates), built once
/// per process: loading the roots is slow (macOS reads the keychain), and every
/// reconnect would repeat it. A change to the system's roots is picked up at
/// the next start. A failed load is not kept; the next call tries again.
pub fn native_roots_client_config() -> std::io::Result<Arc<rustls::ClientConfig>> {
    let provider = installed_provider().map_err(std::io::Error::other)?;
    static CONFIG: Mutex<Option<Arc<rustls::ClientConfig>>> = Mutex::new(None);
    if let Some(config) = CONFIG
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
    {
        return Ok(Arc::clone(config));
    }
    // Loaded without the lock: a load that never returns (a stuck keychain) must not hold up
    // the next attempt. Callers at the same time may each load; the first one kept is shared.
    let loaded = load_native_roots_client_config(provider)?;
    let mut config = CONFIG.lock().unwrap_or_else(PoisonError::into_inner);
    Ok(Arc::clone(config.get_or_insert(loaded)))
}

fn load_native_roots_client_config(
    provider: Arc<rustls::crypto::CryptoProvider>,
) -> std::io::Result<Arc<rustls::ClientConfig>> {
    #[cfg(test)]
    tests::ROOT_LOADS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let rustls_native_certs::CertificateResult { certs, errors, .. } =
        rustls_native_certs::load_native_certs();
    if !errors.is_empty() {
        tracing::warn!(errors = ?errors, "some native root certificates could not be loaded");
    }
    if certs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("no native root CA certificates found (errors: {errors:?})"),
        ));
    }
    let mut roots = rustls::RootCertStore::empty();
    let (added, ignored) = roots.add_parsable_certificates(certs);
    tracing::debug!(added, ignored, "loaded the native root certificates");
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(std::io::Error::other)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    // A configuration per connection (tungstenite's default) never resumed a session. A shared
    // one would, and a resumed session is not checked against the server's certificate again.
    config.resumption = rustls::client::Resumption::disabled();
    Ok(Arc::new(config))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// How often this process has loaded the system's root certificates.
    pub(crate) static ROOT_LOADS: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);

    /// The number of loads is checked in a process of its own, where no other test loads at the
    /// same time (`wss_connects_reuse_the_loaded_root_certificates`).
    #[test]
    fn the_native_roots_configuration_is_loaded_once_and_shared() {
        install_crypto_provider().expect("install hybrid aws-lc-rs provider");
        let first = native_roots_client_config().expect("native roots");
        let second = native_roots_client_config().expect("native roots");
        assert!(Arc::ptr_eq(&first, &second));
        // Shared across connections, it never resumes a session.
        assert_eq!(
            format!("{:?}", first.resumption),
            format!("{:?}", rustls::client::Resumption::disabled())
        );
    }

    #[test]
    fn reqwest_and_ureq_builders_succeed_after_install() {
        install_crypto_provider().expect("first install");
        install_crypto_provider().expect("idempotent second install");
        let provider = rustls::crypto::CryptoProvider::get_default().expect("default provider");
        assert!(!provider.fips(), "FIPS mode must be off");
        let groups: Vec<rustls::NamedGroup> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            groups.first(),
            Some(&rustls::NamedGroup::X25519MLKEM768),
            "default provider must list X25519MLKEM768 first; got {groups:?}"
        );
        let mut classical: Vec<u16> = groups[1..].iter().map(|&g| u16::from(g)).collect();
        classical.sort_unstable();
        let mut expected_classical = [
            u16::from(rustls::NamedGroup::X25519),
            u16::from(rustls::NamedGroup::secp256r1),
            u16::from(rustls::NamedGroup::secp384r1),
        ];
        expected_classical.sort_unstable();
        assert_eq!(
            classical.as_slice(),
            expected_classical.as_slice(),
            "classical fallback groups must match {{X25519, secp256r1, secp384r1}}; got {groups:?}"
        );
        reqwest_client_builder()
            .expect("reqwest builder")
            .build()
            .expect("reqwest client builds with the installed provider");
        let _agent: ureq::Agent = ureq_config_builder().expect("ureq builder").build().into();
    }
}
