//! Isolated-process regression test: `wsmp::tls` must refuse to proceed (no
//! silent fallback) when a foreign rustls crypto provider is already installed
//! before `wsmp::tls::install_crypto_provider` runs.

#[test]
fn refuses_foreign_preinstalled_crypto_provider() {
    let mut classical = rustls::crypto::aws_lc_rs::default_provider();
    classical
        .kx_groups
        .retain(|group| group.name() == rustls::NamedGroup::X25519);
    classical
        .install_default()
        .expect("install foreign classical-only provider first");

    let err = wsmp::tls::install_crypto_provider()
        .expect_err("install_crypto_provider must refuse an already-installed foreign provider");
    assert!(
        err.to_string().contains("already installed"),
        "unexpected error: {err:#}"
    );

    assert!(
        wsmp::tls::reqwest_client_builder().is_err(),
        "reqwest_client_builder must fail closed on a foreign provider"
    );
    assert!(
        wsmp::tls::ureq_config_builder().is_err(),
        "ureq_config_builder must fail closed on a foreign provider"
    );
    assert!(
        wsmp::tls::native_roots_client_config().is_err(),
        "native_roots_client_config must fail closed on a foreign provider"
    );
    assert!(
        wsmp::tls::ws_connector(true).is_err(),
        "ws_connector(true) must fail closed on a foreign provider"
    );
    assert!(
        matches!(wsmp::tls::ws_connector(false), Ok(None)),
        "ws_connector(false) does not use TLS"
    );
}
