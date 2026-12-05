//! Regression test: exactly one rustls crypto provider (`aws-lc-rs`, never
//! `ring`) may be compiled in. With two compiled providers, rustls cannot pick
//! one from crate features and `tungstenite::connect` panics on the first
//! `wss://` connect if `install_crypto_provider` has not run yet.
//!
//! This file runs as its own process and deliberately does not call
//! `wsmp::tls::install_crypto_provider`, so the connect below takes the
//! crate-feature fallback path and proves rustls selects `aws-lc-rs` with
//! `prefer-post-quantum` and without FIPS.

use std::net::TcpListener;
use std::thread;
use std::time::Duration;

#[test]
fn wss_connect_selects_the_single_compiled_provider() {
    // A listener that never speaks TLS: the connect must fail with an error,
    // not panic while building the rustls client config.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
    let port = listener.local_addr().expect("listener address").port();
    thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            thread::sleep(Duration::from_millis(200));
            drop(stream);
        }
    });

    let result = tungstenite::connect(format!("wss://localhost:{port}/"));
    assert!(
        result.is_err(),
        "the fake server cannot complete a TLS handshake"
    );

    let provider = rustls::crypto::CryptoProvider::get_default()
        .expect("single compiled provider installed by rustls");
    assert!(!provider.fips(), "FIPS mode must be off");
    assert_eq!(
        provider.kx_groups.first().map(|group| group.name()),
        Some(rustls::NamedGroup::X25519MLKEM768),
        "compiled provider must prefer X25519MLKEM768"
    );
}
