//! Wire-level TLS key-exchange tests and source/lockfile guards.
//!
//! Proves that every outbound TLS client in `wsmp` (`tungstenite`, `reqwest`,
//! `ureq`, and production entry points) offers hybrid `X25519MLKEM768`
//! (`0x11ec`) first in its ClientHello, completes a real TLS 1.3 hybrid key
//! exchange against a hybrid-capable server, and still completes a real
//! classical `X25519` handshake against a classical-only server.

use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use p256::ecdsa::SigningKey;
use p256::ecdsa::signature::Signer;
use p256::elliptic_curve::Generate;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use rustls::{
    ClientConfig, ClientConnection, NamedGroup, ProtocolVersion, ServerConfig, ServerConnection,
    StreamOwned,
};

const GROUP_X25519MLKEM768: u16 = 0x11ec;
const GROUP_X25519: u16 = 0x001d;
const GROUP_SECP256R1: u16 = 0x0017;
const GROUP_SECP384R1: u16 = 0x0018;
const X25519MLKEM768_SHARE_LEN: usize = 1216;
const X25519_SHARE_LEN: usize = 32;

const CONTENT_TYPE_ALERT: u8 = 21;
const CONTENT_TYPE_HANDSHAKE: u8 = 22;
const CONTENT_TYPE_APPLICATION_DATA: u8 = 23;

const PROBE_DEADLINE: Duration = Duration::from_secs(60);
const PROBE_IO_TIMEOUT: Duration = Duration::from_secs(30);

const PROXY_ENV_VARS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

// ── Minimal ASN.1 DER encoder for ephemeral test CA + server leaf chain ──────

fn der_len(len: usize) -> Vec<u8> {
    if len < 0x80 {
        vec![len as u8]
    } else if len <= 0xff {
        vec![0x81, len as u8]
    } else {
        vec![0x82, (len >> 8) as u8, (len & 0xff) as u8]
    }
}

fn der_tlv(tag: u8, value: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 3 + value.len());
    out.push(tag);
    out.extend_from_slice(&der_len(value.len()));
    out.extend_from_slice(value);
    out
}

fn der_seq(items: &[Vec<u8>]) -> Vec<u8> {
    let body: Vec<u8> = items.iter().flat_map(|item| item.iter().copied()).collect();
    der_tlv(0x30, &body)
}

fn der_set(items: &[Vec<u8>]) -> Vec<u8> {
    let body: Vec<u8> = items.iter().flat_map(|item| item.iter().copied()).collect();
    der_tlv(0x31, &body)
}

fn der_integer_u8(v: u8) -> Vec<u8> {
    der_tlv(0x02, &[v])
}

fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
    der_bit_string_with_unused(0, bytes)
}

fn der_bit_string_with_unused(unused_bits: u8, bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(1 + bytes.len());
    body.push(unused_bits);
    body.extend_from_slice(bytes);
    der_tlv(0x03, &body)
}

fn der_octet_string(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x04, bytes)
}

fn der_oid(encoded: &[u8]) -> Vec<u8> {
    der_tlv(0x06, encoded)
}

fn der_utf8(text: &str) -> Vec<u8> {
    der_tlv(0x0c, text.as_bytes())
}

fn der_utc_time(text: &str) -> Vec<u8> {
    der_tlv(0x17, text.as_bytes())
}

fn der_explicit(tag_num: u8, inner: &[u8]) -> Vec<u8> {
    der_tlv(0xa0 | tag_num, inner)
}

fn der_bool(v: bool) -> Vec<u8> {
    der_tlv(0x01, &[if v { 0xff } else { 0x00 }])
}

fn encode_p256_pkcs8(signing_key: &SigningKey) -> PrivateKeyDer<'static> {
    let oid_ec_public_key = der_oid(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
    let oid_prime256v1 = der_oid(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);
    let scalar = signing_key.to_bytes();
    let pub_point = signing_key.verifying_key().to_sec1_point(false);
    let ec_private_key = der_seq(&[
        der_integer_u8(1),
        der_octet_string(scalar.as_slice()),
        der_explicit(1, &der_bit_string(pub_point.as_bytes())),
    ]);
    let pkcs8 = der_seq(&[
        der_integer_u8(0),
        der_seq(&[oid_ec_public_key, oid_prime256v1]),
        der_octet_string(&ec_private_key),
    ]);
    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8))
}

fn encode_p256_spki(signing_key: &SigningKey) -> Vec<u8> {
    let oid_ec_public_key = der_oid(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
    let oid_prime256v1 = der_oid(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]);
    let pub_point = signing_key.verifying_key().to_sec1_point(false);
    der_seq(&[
        der_seq(&[oid_ec_public_key, oid_prime256v1]),
        der_bit_string(pub_point.as_bytes()),
    ])
}

fn encode_cn_name(cn: &str) -> Vec<u8> {
    let oid_cn = der_oid(&[0x55, 0x04, 0x03]);
    der_seq(&[der_set(&[der_seq(&[oid_cn, der_utf8(cn)])])])
}

/// Generate a fresh ephemeral ECDSA P-256 test CA (`cA = true`) and a separate
/// server end-entity leaf certificate (`cA = false`, valid for `localhost` and
/// `127.0.0.1`) signed by that CA. Private keys exist only in memory.
fn generate_ephemeral_ca_and_leaf() -> (
    CertificateDer<'static>,
    CertificateDer<'static>,
    PrivateKeyDer<'static>,
) {
    let ca_key = SigningKey::try_generate().expect("generate ephemeral CA key");
    let leaf_key = SigningKey::try_generate().expect("generate ephemeral leaf key");

    // 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
    let oid_ecdsa_sha256 = der_oid(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);
    // 2.5.29.19 (basicConstraints)
    let oid_basic_constraints = der_oid(&[0x55, 0x1d, 0x13]);
    // 2.5.29.15 (keyUsage)
    let oid_key_usage = der_oid(&[0x55, 0x1d, 0x0f]);
    // 2.5.29.37 (extKeyUsage)
    let oid_ext_key_usage = der_oid(&[0x55, 0x1d, 0x25]);
    // 1.3.6.1.5.5.7.3.1 (id-kp-serverAuth)
    let oid_server_auth = der_oid(&[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]);
    // 2.5.29.17 (subjectAltName)
    let oid_san = der_oid(&[0x55, 0x1d, 0x11]);

    let sig_alg = der_seq(&[oid_ecdsa_sha256]);
    let validity = der_seq(&[der_utc_time("250101000000Z"), der_utc_time("491231235959Z")]);
    let ca_name = encode_cn_name("wsmp-test-ca");
    let leaf_name = encode_cn_name("localhost");

    // Root CA certificate (cA = true, keyCertSign | cRLSign).
    let ca_bc = der_seq(&[
        oid_basic_constraints.clone(),
        der_bool(true),
        der_octet_string(&der_seq(&[der_bool(true)])),
    ]);
    let ca_ku = der_seq(&[
        oid_key_usage.clone(),
        der_bool(true),
        der_octet_string(&der_bit_string_with_unused(1, &[0x06])),
    ]);
    let ca_tbs = der_seq(&[
        der_explicit(0, &der_integer_u8(2)),
        der_integer_u8(1),
        sig_alg.clone(),
        ca_name.clone(),
        validity.clone(),
        ca_name.clone(),
        encode_p256_spki(&ca_key),
        der_explicit(3, &der_seq(&[ca_bc, ca_ku])),
    ]);
    let ca_sig: p256::ecdsa::DerSignature = ca_key.sign(&ca_tbs);
    let ca_cert = CertificateDer::from(der_seq(&[
        ca_tbs,
        sig_alg.clone(),
        der_bit_string(ca_sig.as_bytes()),
    ]));

    // Server leaf certificate (cA = false, digitalSignature, serverAuth, SAN).
    let leaf_bc = der_seq(&[
        oid_basic_constraints,
        der_bool(true),
        der_octet_string(&der_seq(&[])),
    ]);
    let leaf_ku = der_seq(&[
        oid_key_usage,
        der_bool(true),
        der_octet_string(&der_bit_string_with_unused(7, &[0x80])),
    ]);
    let leaf_eku = der_seq(&[
        oid_ext_key_usage,
        der_octet_string(&der_seq(&[oid_server_auth])),
    ]);
    let leaf_san = der_seq(&[
        oid_san,
        der_octet_string(&der_seq(&[
            der_tlv(0x82, b"localhost"),
            der_tlv(0x87, &[127, 0, 0, 1]),
        ])),
    ]);
    let leaf_tbs = der_seq(&[
        der_explicit(0, &der_integer_u8(2)),
        der_integer_u8(2),
        sig_alg.clone(),
        ca_name,
        validity,
        leaf_name,
        encode_p256_spki(&leaf_key),
        der_explicit(3, &der_seq(&[leaf_bc, leaf_ku, leaf_eku, leaf_san])),
    ]);
    let leaf_sig: p256::ecdsa::DerSignature = ca_key.sign(&leaf_tbs);
    let leaf_cert = CertificateDer::from(der_seq(&[
        leaf_tbs,
        sig_alg,
        der_bit_string(leaf_sig.as_bytes()),
    ]));

    (ca_cert, leaf_cert, encode_p256_pkcs8(&leaf_key))
}

fn build_server_config(hybrid: bool) -> (Arc<ServerConfig>, CertificateDer<'static>) {
    let (ca_cert, leaf_cert, leaf_key) = generate_ephemeral_ca_and_leaf();
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    if !hybrid {
        provider
            .kx_groups
            .retain(|group| group.name() == NamedGroup::X25519);
    }
    let config = ServerConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .expect("safe default protocol versions")
        .with_no_client_auth()
        .with_single_cert(vec![leaf_cert], leaf_key)
        .expect("build test server config");
    (Arc::new(config), ca_cert)
}

// ── Strict TLS record and ClientHello parser ─────────────────────────────────

#[derive(Debug, PartialEq, Eq)]
struct ParsedClientHello {
    supported_groups: Vec<u16>,
    key_shares: Vec<(u16, usize)>,
}

fn read_u16_be(slice: &[u8], offset: &mut usize) -> Result<u16, String> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| "u16 offset overflow".to_string())?;
    let bytes = slice
        .get(*offset..end)
        .ok_or_else(|| format!("unexpected EOF reading u16 at {}", *offset))?;
    *offset = end;
    Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_u24_be(slice: &[u8], offset: &mut usize) -> Result<usize, String> {
    let end = offset
        .checked_add(3)
        .ok_or_else(|| "u24 offset overflow".to_string())?;
    let bytes = slice
        .get(*offset..end)
        .ok_or_else(|| format!("unexpected EOF reading u24 at {}", *offset))?;
    *offset = end;
    Ok(((bytes[0] as usize) << 16) | ((bytes[1] as usize) << 8) | (bytes[2] as usize))
}

fn skip_bytes(slice: &[u8], offset: &mut usize, len: usize) -> Result<(), String> {
    let end = offset
        .checked_add(len)
        .ok_or_else(|| "skip offset overflow".to_string())?;
    if end > slice.len() {
        return Err(format!("truncated slice: need {end}, have {}", slice.len()));
    }
    *offset = end;
    Ok(())
}

/// Read one complete TLS record `(content_type, raw_record_bytes)` from `stream`.
fn read_tls_record(stream: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 5];
    stream.read_exact(&mut header)?;
    let content_type = header[0];
    let length = u16::from_be_bytes([header[3], header[4]]) as usize;
    if length > 16_384 + 2048 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("TLS record length {length} exceeds maximum"),
        ));
    }
    let mut record = Vec::with_capacity(5 + length);
    record.extend_from_slice(&header);
    record.resize(5 + length, 0);
    stream.read_exact(&mut record[5..])?;
    Ok((content_type, record))
}

/// Read enough Handshake TLS records to assemble one complete ClientHello message.
/// Returns `(raw_wire_bytes, handshake_message_bytes)`.
fn read_client_hello_records(stream: &mut TcpStream) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let mut raw_wire = Vec::new();
    let mut handshake_buf = Vec::new();
    let mut expected_msg_len: Option<usize> = None;

    loop {
        let (content_type, record) = read_tls_record(stream)?;
        if content_type != CONTENT_TYPE_HANDSHAKE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("expected TLS handshake record (22), got {content_type}"),
            ));
        }
        handshake_buf.extend_from_slice(&record[5..]);
        raw_wire.extend_from_slice(&record);
        if expected_msg_len.is_none() && handshake_buf.len() >= 4 {
            if handshake_buf[0] != 0x01 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("expected ClientHello (1), got {}", handshake_buf[0]),
                ));
            }
            let body_len = ((handshake_buf[1] as usize) << 16)
                | ((handshake_buf[2] as usize) << 8)
                | (handshake_buf[3] as usize);
            expected_msg_len = Some(4 + body_len);
        }
        if let Some(total) = expected_msg_len
            && handshake_buf.len() >= total
        {
            handshake_buf.truncate(total);
            return Ok((raw_wire, handshake_buf));
        }
    }
}

fn parse_client_hello_message(msg: &[u8]) -> Result<ParsedClientHello, String> {
    if msg.len() < 4 || msg[0] != 0x01 {
        return Err("not a ClientHello handshake message".to_string());
    }
    let mut offset = 1;
    let body_len = read_u24_be(msg, &mut offset)?;
    if offset + body_len != msg.len() {
        return Err(format!(
            "ClientHello length mismatch: header={body_len}, remaining={}",
            msg.len() - offset
        ));
    }
    // legacy_version (2) + random (32)
    skip_bytes(msg, &mut offset, 34)?;
    // legacy_session_id (1-byte length + bytes)
    let session_id_len = *msg
        .get(offset)
        .ok_or_else(|| "missing session_id_len".to_string())? as usize;
    offset += 1;
    skip_bytes(msg, &mut offset, session_id_len)?;
    // cipher_suites (2-byte length + bytes)
    let cipher_suites_len = read_u16_be(msg, &mut offset)? as usize;
    skip_bytes(msg, &mut offset, cipher_suites_len)?;
    // legacy_compression_methods (1-byte length + bytes)
    let comp_len = *msg
        .get(offset)
        .ok_or_else(|| "missing compression_methods_len".to_string())? as usize;
    offset += 1;
    skip_bytes(msg, &mut offset, comp_len)?;
    // extensions (2-byte length + entries)
    let extensions_len = read_u16_be(msg, &mut offset)? as usize;
    let extensions_end = offset
        .checked_add(extensions_len)
        .ok_or_else(|| "extensions_len overflow".to_string())?;
    if extensions_end != msg.len() {
        return Err(format!(
            "extensions end ({extensions_end}) != message len ({})",
            msg.len()
        ));
    }

    let mut supported_groups = None;
    let mut key_shares = None;
    while offset < extensions_end {
        let ext_type = read_u16_be(msg, &mut offset)?;
        let ext_len = read_u16_be(msg, &mut offset)? as usize;
        let ext_end = offset
            .checked_add(ext_len)
            .ok_or_else(|| "ext_len overflow".to_string())?;
        if ext_end > extensions_end {
            return Err(format!("extension 0x{ext_type:04x} overflows extensions"));
        }
        let ext_data = &msg[offset..ext_end];
        offset = ext_end;

        match ext_type {
            0x000a => {
                // supported_groups
                let mut pos = 0;
                let list_len = read_u16_be(ext_data, &mut pos)? as usize;
                if !list_len.is_multiple_of(2) || pos + list_len != ext_data.len() {
                    return Err("malformed supported_groups extension".to_string());
                }
                let mut groups = Vec::with_capacity(list_len / 2);
                while pos < ext_data.len() {
                    groups.push(read_u16_be(ext_data, &mut pos)?);
                }
                supported_groups = Some(groups);
            }
            0x0033 => {
                // key_share (ClientHello)
                let mut pos = 0;
                let shares_len = read_u16_be(ext_data, &mut pos)? as usize;
                if pos + shares_len != ext_data.len() {
                    return Err("malformed key_share extension".to_string());
                }
                let mut shares = Vec::new();
                while pos < ext_data.len() {
                    let group = read_u16_be(ext_data, &mut pos)?;
                    let key_len = read_u16_be(ext_data, &mut pos)? as usize;
                    skip_bytes(ext_data, &mut pos, key_len)?;
                    shares.push((group, key_len));
                }
                key_shares = Some(shares);
            }
            _ => {}
        }
    }

    Ok(ParsedClientHello {
        supported_groups: supported_groups
            .ok_or_else(|| "ClientHello missing supported_groups extension".to_string())?,
        key_shares: key_shares
            .ok_or_else(|| "ClientHello missing key_share extension".to_string())?,
    })
}

// ── Loopback TLS 1.3 key-exchange probe server ───────────────────────────────

#[derive(Debug)]
struct ProbeObservation {
    client_hello: ParsedClientHello,
    protocol_version: Option<ProtocolVersion>,
    negotiated_group: Option<NamedGroup>,
    client_reply_record_types: Vec<u8>,
    saw_decrypted_client_alert: bool,
}

impl ProbeObservation {
    fn assert_verified_key_exchange(&self, expected_group: NamedGroup) {
        assert_eq!(
            self.protocol_version,
            Some(ProtocolVersion::TLSv1_3),
            "expected TLS 1.3 handshake"
        );
        assert_eq!(
            self.negotiated_group,
            Some(expected_group),
            "server negotiated wrong key-exchange group"
        );
        assert!(
            self.client_reply_record_types
                .contains(&CONTENT_TYPE_APPLICATION_DATA),
            "client sent no encrypted TLS 1.3 record (type 23); record types={:?}",
            self.client_reply_record_types
        );
        assert!(
            !self.client_reply_record_types.contains(&CONTENT_TYPE_ALERT),
            "client sent a plaintext TLS alert (type 21) instead of completing key exchange; record types={:?}",
            self.client_reply_record_types
        );
        assert!(
            self.saw_decrypted_client_alert,
            "server did not decrypt the client's post-key-exchange certificate alert"
        );
    }

    fn assert_hybrid_client_hello(&self) {
        assert_eq!(
            self.client_hello.supported_groups.first().copied(),
            Some(GROUP_X25519MLKEM768),
            "ClientHello supported_groups must list X25519MLKEM768 (0x11ec) first: {:?}",
            self.client_hello.supported_groups
        );
        let mut classical = self.client_hello.supported_groups[1..].to_vec();
        classical.sort_unstable();
        let mut expected_classical = [GROUP_X25519, GROUP_SECP256R1, GROUP_SECP384R1];
        expected_classical.sort_unstable();
        assert_eq!(
            classical.as_slice(),
            expected_classical.as_slice(),
            "ClientHello supported_groups must list classical fallbacks after X25519MLKEM768: {:?}",
            self.client_hello.supported_groups
        );
        assert_eq!(
            self.client_hello.key_shares.first().copied(),
            Some((GROUP_X25519MLKEM768, X25519MLKEM768_SHARE_LEN)),
            "ClientHello must send X25519MLKEM768 (1216 B) key share in the first flight"
        );
        assert!(
            self.client_hello
                .key_shares
                .contains(&(GROUP_X25519, X25519_SHARE_LEN)),
            "ClientHello should include X25519 (32 B) fallback key share alongside hybrid: {:?}",
            self.client_hello.key_shares
        );
    }
}

fn spawn_tls_probe_server(
    hybrid: bool,
) -> (u16, thread::JoinHandle<Result<ProbeObservation, String>>) {
    let (server_config, _ca_cert) = build_server_config(hybrid);
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback probe listener");
    let port = listener.local_addr().expect("probe addr").port();

    let handle = thread::spawn(move || -> Result<ProbeObservation, String> {
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("set_nonblocking: {e}"))?;
        let deadline = Instant::now() + PROBE_DEADLINE;
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err("timed out waiting for client connection".to_string());
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(err) => return Err(format!("accept failed: {err}")),
            }
        };
        stream
            .set_nonblocking(false)
            .map_err(|e| format!("set_blocking: {e}"))?;
        stream
            .set_read_timeout(Some(PROBE_IO_TIMEOUT))
            .map_err(|e| format!("set_read_timeout: {e}"))?;
        stream
            .set_write_timeout(Some(PROBE_IO_TIMEOUT))
            .map_err(|e| format!("set_write_timeout: {e}"))?;

        let (raw_hello, hello_msg) =
            read_client_hello_records(&mut stream).map_err(|e| format!("read ClientHello: {e}"))?;
        let client_hello = parse_client_hello_message(&hello_msg)?;

        let mut server = ServerConnection::new(server_config)
            .map_err(|e| format!("ServerConnection::new: {e}"))?;
        let mut cursor = io::Cursor::new(&raw_hello);
        server
            .read_tls(&mut cursor)
            .map_err(|e| format!("server.read_tls(ClientHello): {e}"))?;
        server
            .process_new_packets()
            .map_err(|e| format!("server.process_new_packets(ClientHello): {e}"))?;

        // Capture the server's real TLS 1.3 flight (ServerHello + ChangeCipherSpec +
        // encrypted EncryptedExtensions/Certificate/CertificateVerify/Finished).
        // Split plaintext records (ServerHello / CCS) from the encrypted handshake
        // flight so rustls clients on non-vectored transports (such as ureq) flush
        // their ChangeCipherSpec before validating the certificate and then transmit
        // their encrypted TLS 1.3 alert (record type 23) cleanly.
        let mut server_flight = Vec::new();
        while server.wants_write() {
            server
                .write_tls(&mut server_flight)
                .map_err(|e| format!("server.write_tls: {e}"))?;
        }
        let mut split_at = server_flight.len();
        let mut pos = 0usize;
        while pos + 5 <= server_flight.len() {
            let rec_type = server_flight[pos];
            let rec_len =
                u16::from_be_bytes([server_flight[pos + 3], server_flight[pos + 4]]) as usize;
            let next = pos + 5 + rec_len;
            if next > server_flight.len() {
                break;
            }
            if rec_type == CONTENT_TYPE_APPLICATION_DATA {
                split_at = pos;
                break;
            }
            pos = next;
        }
        stream
            .write_all(&server_flight[..split_at])
            .map_err(|e| format!("write ServerHello flight: {e}"))?;
        stream.flush().map_err(|e| format!("flush: {e}"))?;

        let protocol_version = server.protocol_version();
        let negotiated_group = server.negotiated_key_exchange_group().map(|g| g.name());

        let mut client_reply_record_types = Vec::new();
        let mut saw_decrypted_client_alert = false;

        if split_at < server_flight.len() {
            // Deterministically await the client's first post-ServerHello record
            // using the full probe I/O timeout (no short heuristic timeout that
            // could race on a loaded runner or discard a partial record). Real
            // rustls clients send ChangeCipherSpec (type 20) immediately upon
            // processing ServerHello; a spoofed plaintext alert (type 21) returns
            // immediately and is rejected by `assert_verified_key_exchange`.
            match read_tls_record(&mut stream) {
                Ok((content_type, record)) => {
                    client_reply_record_types.push(content_type);
                    let mut reply_cursor = io::Cursor::new(&record);
                    server
                        .read_tls(&mut reply_cursor)
                        .map_err(|e| format!("server.read_tls(pre-cert reply): {e}"))?;
                    match server.process_new_packets() {
                        Ok(_) => {}
                        Err(rustls::Error::AlertReceived(_)) => {
                            return Ok(ProbeObservation {
                                client_hello,
                                protocol_version,
                                negotiated_group,
                                client_reply_record_types,
                                saw_decrypted_client_alert: content_type
                                    == CONTENT_TYPE_APPLICATION_DATA,
                            });
                        }
                        Err(other) => {
                            return Err(format!(
                                "unexpected TLS error on pre-cert client reply: {other:?}"
                            ));
                        }
                    }
                }
                Err(err) => return Err(format!("reading pre-cert client record: {err}")),
            }
            stream
                .write_all(&server_flight[split_at..])
                .map_err(|e| format!("write encrypted server flight: {e}"))?;
            stream.flush().map_err(|e| format!("flush: {e}"))?;
        }

        // Read client reply records one by one, recording their raw wire content
        // types and feeding them to rustls to verify decryption under the derived
        // handshake keys.
        while Instant::now() < deadline {
            match read_tls_record(&mut stream) {
                Ok((content_type, record)) => {
                    client_reply_record_types.push(content_type);
                    let mut reply_cursor = io::Cursor::new(&record);
                    server
                        .read_tls(&mut reply_cursor)
                        .map_err(|e| format!("server.read_tls(reply): {e}"))?;
                    match server.process_new_packets() {
                        Ok(_) => {}
                        Err(rustls::Error::AlertReceived(alert)) => {
                            // Only an encrypted (type 23) record proves the client
                            // derived the handshake traffic keys before alerting.
                            if content_type == CONTENT_TYPE_APPLICATION_DATA {
                                saw_decrypted_client_alert = true;
                            } else {
                                return Ok(ProbeObservation {
                                    client_hello,
                                    protocol_version,
                                    negotiated_group,
                                    client_reply_record_types,
                                    saw_decrypted_client_alert: false,
                                });
                            }
                            let _ = alert;
                            break;
                        }
                        Err(other) => {
                            return Err(format!("unexpected TLS error on client reply: {other:?}"));
                        }
                    }
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::UnexpectedEof
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::ConnectionAborted
                    ) =>
                {
                    break;
                }
                Err(err) => return Err(format!("reading client reply record: {err}")),
            }
        }

        Ok(ProbeObservation {
            client_hello,
            protocol_version,
            negotiated_group,
            client_reply_record_types,
            saw_decrypted_client_alert,
        })
    });

    (port, handle)
}

// ── Tests ────────────────────────────────────────────────────────────────────

#[test]
fn default_provider_prefers_x25519mlkem768_and_is_not_fips() {
    wsmp::tls::install_crypto_provider().expect("install hybrid aws-lc-rs provider");
    let provider = rustls::crypto::CryptoProvider::get_default().expect("process-default provider");
    assert!(!provider.fips(), "FIPS mode must be disabled");
    let groups: Vec<NamedGroup> = provider.kx_groups.iter().map(|g| g.name()).collect();
    assert_eq!(
        groups.first(),
        Some(&NamedGroup::X25519MLKEM768),
        "default provider must list X25519MLKEM768 first; got {groups:?}"
    );
    assert_eq!(u16::from(groups[0]), GROUP_X25519MLKEM768);
    let mut classical: Vec<u16> = groups[1..].iter().map(|&g| u16::from(g)).collect();
    classical.sort_unstable();
    let mut expected_classical = [GROUP_X25519, GROUP_SECP256R1, GROUP_SECP384R1];
    expected_classical.sort_unstable();
    assert_eq!(
        classical.as_slice(),
        expected_classical.as_slice(),
        "classical fallback groups must match {{X25519, secp256r1, secp384r1}}; got {groups:?}"
    );
}

#[test]
fn full_tls_1_3_round_trip_negotiates_hybrid_and_falls_back_to_classical() {
    wsmp::tls::install_crypto_provider().expect("install hybrid aws-lc-rs provider");
    let hybrid_provider = rustls::crypto::CryptoProvider::get_default()
        .expect("default provider")
        .clone();
    let mut classical_provider = rustls::crypto::aws_lc_rs::default_provider();
    classical_provider
        .kx_groups
        .retain(|group| group.name() == NamedGroup::X25519);
    let classical_provider = Arc::new(classical_provider);

    for (client_provider, server_hybrid, expected_group) in [
        (hybrid_provider.clone(), true, NamedGroup::X25519MLKEM768),
        (hybrid_provider, false, NamedGroup::X25519),
        (classical_provider, true, NamedGroup::X25519),
    ] {
        let (server_config, ca_cert) = build_server_config(server_hybrid);
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca_cert).expect("add ephemeral test CA");
        let client_config = Arc::new(
            ClientConfig::builder_with_provider(client_provider)
                .with_safe_default_protocol_versions()
                .expect("safe default versions")
                .with_root_certificates(roots)
                .with_no_client_auth(),
        );

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_thread = thread::spawn(move || {
            let (tcp, _) = listener.accept().expect("accept");
            tcp.set_read_timeout(Some(PROBE_IO_TIMEOUT))
                .expect("timeout");
            tcp.set_write_timeout(Some(PROBE_IO_TIMEOUT))
                .expect("timeout");
            let conn = ServerConnection::new(server_config).expect("server conn");
            let mut tls = StreamOwned::new(conn, tcp);
            let mut req = [0u8; 4];
            tls.read_exact(&mut req).expect("server read");
            assert_eq!(&req, b"ping");
            tls.write_all(b"pong").expect("server write");
            tls.flush().expect("server flush");
            (
                tls.conn.protocol_version(),
                tls.conn.negotiated_key_exchange_group().map(|g| g.name()),
            )
        });

        let tcp = TcpStream::connect(addr).expect("connect");
        tcp.set_read_timeout(Some(PROBE_IO_TIMEOUT))
            .expect("timeout");
        tcp.set_write_timeout(Some(PROBE_IO_TIMEOUT))
            .expect("timeout");
        let server_name = ServerName::try_from("localhost").expect("server name");
        let conn = ClientConnection::new(client_config, server_name).expect("client conn");
        let mut tls = StreamOwned::new(conn, tcp);
        tls.write_all(b"ping").expect("client write");
        tls.flush().expect("client flush");
        let mut resp = [0u8; 4];
        tls.read_exact(&mut resp).expect("client read");
        assert_eq!(&resp, b"pong");

        assert_eq!(tls.conn.protocol_version(), Some(ProtocolVersion::TLSv1_3));
        assert_eq!(
            tls.conn.negotiated_key_exchange_group().map(|g| g.name()),
            Some(expected_group)
        );
        let (srv_ver, srv_group) = server_thread.join().expect("server thread");
        assert_eq!(srv_ver, Some(ProtocolVersion::TLSv1_3));
        assert_eq!(srv_group, Some(expected_group));
    }
}

#[test]
fn tungstenite_ws_connector_negotiates_x25519mlkem768_and_classical_fallback() {
    for (hybrid, expected_group) in [
        (true, NamedGroup::X25519MLKEM768),
        (false, NamedGroup::X25519),
    ] {
        let (port, handle) = spawn_tls_probe_server(hybrid);
        let connector = wsmp::tls::ws_connector(true).expect("ws_connector");
        let tcp = TcpStream::connect(("127.0.0.1", port)).expect("tcp connect");
        tcp.set_read_timeout(Some(PROBE_IO_TIMEOUT))
            .expect("read timeout");
        tcp.set_write_timeout(Some(PROBE_IO_TIMEOUT))
            .expect("write timeout");
        let url = format!("wss://localhost:{port}/relay");
        let result = tungstenite::client_tls_with_config(url, tcp, None, connector);
        assert!(
            result.is_err(),
            "production verifier must reject untrusted self-signed cert"
        );

        let obs = handle
            .join()
            .expect("probe server thread panicked")
            .expect("probe server failed");
        obs.assert_hybrid_client_hello();
        obs.assert_verified_key_exchange(expected_group);
    }
}

#[test]
fn reqwest_client_negotiates_x25519mlkem768_and_classical_fallback() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    for (hybrid, expected_group) in [
        (true, NamedGroup::X25519MLKEM768),
        (false, NamedGroup::X25519),
    ] {
        let (port, handle) = spawn_tls_probe_server(hybrid);
        let url = format!("https://127.0.0.1:{port}/v1/models");
        let result = rt.block_on(async {
            let client = wsmp::tls::reqwest_client_builder()
                .expect("reqwest builder")
                .timeout(PROBE_IO_TIMEOUT)
                .no_proxy()
                .build()
                .expect("build reqwest client");
            client.get(&url).send().await
        });
        assert!(
            result.is_err(),
            "production verifier must reject untrusted self-signed cert"
        );

        let obs = handle
            .join()
            .expect("probe server thread panicked")
            .expect("probe server failed");
        obs.assert_hybrid_client_hello();
        obs.assert_verified_key_exchange(expected_group);
    }
}

#[test]
fn ureq_client_negotiates_x25519mlkem768_and_classical_fallback() {
    for (hybrid, expected_group) in [
        (true, NamedGroup::X25519MLKEM768),
        (false, NamedGroup::X25519),
    ] {
        let (port, handle) = spawn_tls_probe_server(hybrid);
        let agent: ureq::Agent = wsmp::tls::ureq_config_builder()
            .expect("ureq builder")
            .timeout_global(Some(PROBE_IO_TIMEOUT))
            .proxy(None)
            .build()
            .into();
        let url = format!("https://127.0.0.1:{port}/health");
        let result = agent.get(&url).call();
        assert!(
            result.is_err(),
            "production verifier must reject untrusted self-signed cert"
        );

        let obs = handle
            .join()
            .expect("probe server thread panicked")
            .expect("probe server failed");
        obs.assert_hybrid_client_hello();
        obs.assert_verified_key_exchange(expected_group);
    }
}

/// Runs real production callers (`fetch_well_known`, `enroll`, `download`,
/// `probe_endpoint`) in an isolated child process with all
/// proxy environment variables cleared so external proxy configuration cannot
/// hijack loopback probes, testing both hybrid (`X25519MLKEM768`) and
/// classical-only (`X25519`) servers.
#[test]
fn production_callers_negotiate_hybrid_and_classical_fallback_without_proxy() {
    const CHILD_ENV: &str = "WSMP_TLS_PROD_CALLERS_CHILD";
    if std::env::var_os(CHILD_ENV).is_some() {
        for (hybrid, expected_group) in [
            (true, NamedGroup::X25519MLKEM768),
            (false, NamedGroup::X25519),
        ] {
            // 1. Discovery (`node::auth::fetch_well_known`)
            {
                let (port, handle) = spawn_tls_probe_server(hybrid);
                let result =
                    wsmp::node::auth::fetch_well_known(&format!("https://127.0.0.1:{port}"));
                assert!(result.is_err(), "untrusted cert must be rejected");
                let obs = handle
                    .join()
                    .expect("well-known probe thread")
                    .expect("well-known probe");
                obs.assert_hybrid_client_hello();
                obs.assert_verified_key_exchange(expected_group);
            }

            // 2. Enrollment (`node::auth::enroll`)
            {
                let (port, handle) = spawn_tls_probe_server(hybrid);
                let req = wsmp::node::auth::EnrollRequest {
                    code: "wsmp_enr_AAAAAAAAAAAAAAAAAAAAAAAAAA",
                    identity_public_key: "test",
                    slug: "test-node",
                    hostname: None,
                    replace_confirmed: false,
                };
                let result = wsmp::node::auth::enroll(&format!("https://127.0.0.1:{port}"), &req);
                assert!(result.is_err(), "untrusted cert must be rejected");
                let obs = handle
                    .join()
                    .expect("enroll probe thread")
                    .expect("enroll probe");
                obs.assert_hybrid_client_hello();
                obs.assert_verified_key_exchange(expected_group);
            }

            // 3. Update download (`relay::update::install::download`)
            {
                let (port, handle) = spawn_tls_probe_server(hybrid);
                let dir = tempfile::tempdir().expect("tempdir");
                let dest = dir.path().join("artifact.tar.xz");
                let result = wsmp::relay::update::install::download(
                    &format!("https://127.0.0.1:{port}/wsmp.tar.xz"),
                    &dest,
                );
                assert!(result.is_err(), "untrusted cert must be rejected");
                let obs = handle
                    .join()
                    .expect("download probe thread")
                    .expect("download probe");
                obs.assert_hybrid_client_hello();
                obs.assert_verified_key_exchange(expected_group);
            }

            // 4. Endpoint probe (`host::probe::probe_endpoint`)
            {
                let (port, handle) = spawn_tls_probe_server(hybrid);
                let endpoint = wsmp::node::config::EndpointConfig {
                    slug: "tls-probe".to_string(),
                    base_url: format!("https://127.0.0.1:{port}/v1"),
                    ..wsmp::node::config::EndpointConfig::default()
                };
                let report = wsmp::host::probe::probe_endpoint(&endpoint);
                assert_eq!(
                    report.status,
                    wsmp::node::config::ProbeStatus::Offline,
                    "untrusted cert must make probe fail closed"
                );
                assert!(report.discovered_model_ids.is_empty());
                let obs = handle
                    .join()
                    .expect("endpoint probe thread")
                    .expect("endpoint probe");
                obs.assert_hybrid_client_hello();
                obs.assert_verified_key_exchange(expected_group);
            }
        }
        return;
    }

    let exe = std::env::current_exe().expect("current test executable");
    let mut cmd = Command::new(exe);
    cmd.arg("--exact")
        .arg("production_callers_negotiate_hybrid_and_classical_fallback_without_proxy")
        .arg("--nocapture")
        .env(CHILD_ENV, "1");
    for var in PROXY_ENV_VARS {
        cmd.env_remove(var);
    }
    let mut child = cmd.spawn().expect("spawn isolated production-caller child");
    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        if let Some(status) = child.try_wait().expect("poll child") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("isolated production-caller TLS test exceeded 120s deadline");
        }
        thread::sleep(Duration::from_millis(50));
    };
    assert!(
        status.success(),
        "isolated production-caller TLS child failed with status {status}"
    );
}

#[test]
fn a_plaintext_certificate_alert_does_not_prove_key_exchange() {
    wsmp::tls::install_crypto_provider().expect("install provider");
    let (port, handle) = spawn_tls_probe_server(true);

    // Build a real ClientHello using rustls, send it, read the server flight,
    // and reply with a PLAINTEXT TLS alert (content type 21, unknown_ca)
    // without deriving keys.
    let provider = rustls::crypto::CryptoProvider::get_default()
        .expect("default provider")
        .clone();
    let client_config = Arc::new(
        ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("safe default versions")
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth(),
    );
    let mut client = ClientConnection::new(
        client_config,
        ServerName::try_from("localhost").expect("server name"),
    )
    .expect("client conn");

    let mut tcp = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    tcp.set_read_timeout(Some(PROBE_IO_TIMEOUT))
        .expect("timeout");
    tcp.set_write_timeout(Some(PROBE_IO_TIMEOUT))
        .expect("timeout");
    while client.wants_write() {
        client.write_tls(&mut tcp).expect("write ClientHello");
    }
    tcp.flush().expect("flush");
    // Drain at least one server record (ServerHello).
    let _ = read_tls_record(&mut tcp).expect("read server record");
    // Send a plaintext fatal alert: content_type=21, version=0x0303, len=2, fatal(2), unknown_ca(48).
    tcp.write_all(&[CONTENT_TYPE_ALERT, 0x03, 0x03, 0x00, 0x02, 0x02, 48])
        .expect("write plaintext alert");
    tcp.flush().expect("flush");
    // Half-close write and drain any remaining server bytes (e.g. ChangeCipherSpec)
    // before dropping the socket so Windows Winsock does not emit TCP RST (10054)
    // while the probe server is still reading the plaintext alert.
    let _ = tcp.shutdown(std::net::Shutdown::Write);
    let _ = io::copy(&mut tcp, &mut io::sink());
    drop(tcp);

    let obs = handle
        .join()
        .expect("probe server thread")
        .expect("probe server result");
    assert!(
        obs.client_reply_record_types.contains(&CONTENT_TYPE_ALERT),
        "expected plaintext alert record"
    );
    assert!(
        !obs.saw_decrypted_client_alert,
        "plaintext alert must NOT count as a decrypted post-key-exchange alert"
    );
    let panic_result = std::panic::catch_unwind(|| {
        obs.assert_verified_key_exchange(NamedGroup::X25519MLKEM768);
    });
    assert!(
        panic_result.is_err(),
        "assert_verified_key_exchange must reject a plaintext TLS alert"
    );
}

#[test]
fn client_hello_parser_rejects_truncated_input() {
    assert!(parse_client_hello_message(&[]).is_err());
    assert!(parse_client_hello_message(&[0x02, 0x00, 0x00, 0x00]).is_err());
    assert!(parse_client_hello_message(&[0x01, 0x00, 0x00, 0x10, 0x03, 0x03]).is_err());
}

// ── Static production-code & manifest/lockfile guards ────────────────────────

/// If `bytes[i..]` starts a Rust char/byte-char literal (`'a'`, `'"'`, `'\''`,
/// `'\x22'`, `'\u{22}'`, `b'"'`), returns the length in bytes to consume; else
/// `None` (so Rust lifetimes like `'a` or `'static` are left intact).
fn match_char_literal(bytes: &[u8], i: usize) -> Option<usize> {
    let len = bytes.len();
    let quote_pos = if bytes[i] == b'\'' {
        i
    } else if bytes[i] == b'b'
        && i + 1 < len
        && bytes[i + 1] == b'\''
        && (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_'))
    {
        i + 1
    } else {
        return None;
    };
    let next = quote_pos + 1;
    if next >= len {
        return None;
    }
    if bytes[next] == b'\\' {
        // Escaped char literal: \n, \', \", \xNN, \u{...}
        let mut j = next + 1;
        if j >= len {
            return None;
        }
        match bytes[j] {
            b'x' => j += 3,
            b'u' if j + 1 < len && bytes[j + 1] == b'{' => {
                j += 2;
                while j < len && bytes[j] != b'}' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j >= len || bytes[j] != b'}' {
                    return None;
                }
                j += 1;
            }
            _ => j += 1,
        }
        if j < len && bytes[j] == b'\'' {
            return Some(j + 1 - i);
        }
        return None;
    }
    // Unescaped single UTF-8 scalar followed immediately by closing `'`.
    let rest = std::str::from_utf8(&bytes[next..]).ok()?;
    let ch = rest.chars().next()?;
    if ch == '\'' || ch == '\n' {
        return None;
    }
    let close = next + ch.len_utf8();
    if close < len && bytes[close] == b'\'' {
        Some(close + 1 - i)
    } else {
        None
    }
}

/// Returns true ONLY when `attr` is strictly test-only (`#[cfg(test)]` or
/// `#[cfg(all(...))]` with `test` as a top-level argument inside `all(...)`).
/// Never treats `#[cfg(any(test, unix))]` or `#[cfg(not(test))]` as test-only.
fn is_strictly_cfg_test(attr: &str) -> bool {
    let compact: String = attr.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == "#[cfg(test)]" {
        return true;
    }
    let Some(inner) = compact
        .strip_prefix("#[cfg(all(")
        .and_then(|s| s.strip_suffix("))]"))
    else {
        return false;
    };
    let mut depth = 0usize;
    let mut arg_start = 0usize;
    for (idx, ch) in inner.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                if &inner[arg_start..idx] == "test" {
                    return true;
                }
                arg_start = idx + 1;
            }
            _ => {}
        }
    }
    depth == 0 && &inner[arg_start..] == "test"
}

/// Strip Rust comments, string/char literals, and strictly test-only
/// `#[cfg(test)]` / `#[cfg(all(test, ...))]` items so the guard checks only
/// production code.
fn strip_non_production_rust(src: &str) -> String {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut cleaned = String::with_capacity(len);
    let mut i = 0;

    // Pass 1: replace comments, char literals, and string literals with spaces
    // (preserving newlines).
    while i < len {
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            while i < len && bytes[i] != b'\n' {
                cleaned.push(' ');
                i += 1;
            }
            continue;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            cleaned.push_str("  ");
            i += 2;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    cleaned.push_str("  ");
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    cleaned.push_str("  ");
                    i += 2;
                } else {
                    cleaned.push(if bytes[i] == b'\n' { '\n' } else { ' ' });
                    i += 1;
                }
            }
            continue;
        }
        if let Some(span) = match_char_literal(bytes, i) {
            for _ in 0..span {
                cleaned.push(' ');
            }
            i += span;
            continue;
        }
        // Raw string literal: r#"..."# or br#"..."#
        let is_raw = (bytes[i] == b'r'
            && (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_')))
            || (bytes[i] == b'b'
                && i + 1 < len
                && bytes[i + 1] == b'r'
                && (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_')));
        if is_raw {
            let mut j = i + if bytes[i] == b'b' { 2 } else { 1 };
            let mut hashes = 0usize;
            while j < len && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < len && bytes[j] == b'"' {
                j += 1;
                while i < j {
                    cleaned.push(' ');
                    i += 1;
                }
                while i < len {
                    if bytes[i] == b'"' {
                        let mut k = i + 1;
                        let mut matched = 0usize;
                        while k < len && matched < hashes && bytes[k] == b'#' {
                            matched += 1;
                            k += 1;
                        }
                        if matched == hashes {
                            while i < k {
                                cleaned.push(' ');
                                i += 1;
                            }
                            break;
                        }
                    }
                    cleaned.push(if bytes[i] == b'\n' { '\n' } else { ' ' });
                    i += 1;
                }
                continue;
            }
        }
        // Regular string literal "..."
        if bytes[i] == b'"' {
            cleaned.push(' ');
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    cleaned.push(' ');
                    cleaned.push(if bytes[i + 1] == b'\n' { '\n' } else { ' ' });
                    i += 2;
                } else if bytes[i] == b'"' {
                    cleaned.push(' ');
                    i += 1;
                    break;
                } else {
                    cleaned.push(if bytes[i] == b'\n' { '\n' } else { ' ' });
                    i += 1;
                }
            }
            continue;
        }
        cleaned.push(bytes[i] as char);
        i += 1;
    }

    // Pass 2: drop items annotated strictly with #[cfg(test)] or #[cfg(all(test, ...))].
    let mut out = String::with_capacity(cleaned.len());
    let chars: Vec<char> = cleaned.chars().collect();
    let n = chars.len();
    let mut pos = 0;
    while pos < n {
        if chars[pos] == '#' && pos + 1 < n && chars[pos + 1] == '[' {
            let start = pos;
            let mut depth = 0usize;
            let mut end = pos;
            while end < n {
                if chars[end] == '[' {
                    depth += 1;
                } else if chars[end] == ']' {
                    depth -= 1;
                    if depth == 0 {
                        end += 1;
                        break;
                    }
                }
                end += 1;
            }
            let attr: String = chars[start..end].iter().collect();
            if is_strictly_cfg_test(&attr) {
                pos = end;
                let mut brace_depth = 0usize;
                let mut saw_brace = false;
                while pos < n {
                    let ch = chars[pos];
                    if ch == '\n' {
                        out.push('\n');
                    }
                    if ch == '{' {
                        brace_depth += 1;
                        saw_brace = true;
                    } else if ch == '}' {
                        brace_depth = brace_depth.saturating_sub(1);
                        if saw_brace && brace_depth == 0 {
                            pos += 1;
                            break;
                        }
                    } else if ch == ';' && !saw_brace {
                        pos += 1;
                        break;
                    }
                    pos += 1;
                }
                continue;
            }
        }
        out.push(chars[pos]);
        pos += 1;
    }
    out
}

const FORBIDDEN_PRODUCTION_PATTERNS: &[(&str, &str)] = &[
    (
        "rustls::crypto::ring",
        "ring provider must not be referenced",
    ),
    ("crypto::ring", "ring provider must not be referenced"),
    (
        "install_default",
        "only src/tls.rs may call install_default",
    ),
    (
        "ClientConfig::builder",
        "only src/tls.rs may construct rustls::ClientConfig",
    ),
    (
        "ClientConfig::builder_with_provider",
        "only src/tls.rs may construct rustls::ClientConfig",
    ),
    (
        "reqwest::Client::builder",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "reqwest::Client::new",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "reqwest::Client::default",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "Client::builder(",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "Client::new(",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "Client::default(",
        "use crate::tls::reqwest_client_builder() instead",
    ),
    (
        "ureq::Agent::config_builder",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "Agent::config_builder(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::Agent::new_with",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "Agent::new_with",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::get(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::post(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::put(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::delete(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::patch(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "ureq::head(",
        "use crate::tls::ureq_config_builder() instead",
    ),
    (
        "tungstenite::connect(",
        "use crate::tls::ws_connector() with client_tls_with_config",
    ),
    (
        "tungstenite::connect_with_config",
        "use crate::tls::ws_connector() with client_tls_with_config",
    ),
    (
        "tungstenite::client_tls(",
        "use crate::tls::ws_connector() with client_tls_with_config",
    ),
    (
        "client_tls(",
        "use crate::tls::ws_connector() with client_tls_with_config",
    ),
    (
        "tls_backend_preconfigured",
        "do not replace reqwest's TLS backend",
    ),
    (
        "danger_accept_invalid_certs",
        "never disable TLS certificate verification in production",
    ),
    (
        "unversioned_rustls_crypto_provider",
        "use the process-wide provider from crate::tls",
    ),
];

/// Detect `client_tls_with_config(..., None)` calls where the 4th (connector)
/// argument is a literal `None` instead of `crate::tls::ws_connector(...)`.
fn has_unconfigured_client_tls_call(compact: &str) -> bool {
    let needle = "client_tls_with_config(";
    let mut search = compact;
    while let Some(idx) = search.find(needle) {
        let rest = &search[idx + needle.len()..];
        let mut depth = 1usize;
        let mut args = Vec::new();
        let mut start = 0usize;
        for (pos, ch) in rest.char_indices() {
            match ch {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => {
                    depth -= 1;
                    if depth == 0 {
                        args.push(&rest[start..pos]);
                        break;
                    }
                }
                ',' if depth == 1 => {
                    args.push(&rest[start..pos]);
                    start = pos + 1;
                }
                _ => {}
            }
        }
        if args.get(3).is_some_and(|connector| *connector == "None") {
            return true;
        }
        search = rest;
    }
    false
}

fn scan_production_source(src: &str) -> Vec<&'static str> {
    let prod = strip_non_production_rust(src);
    let compact: String = prod.chars().filter(|c| !c.is_whitespace()).collect();
    let mut hits: Vec<&'static str> = FORBIDDEN_PRODUCTION_PATTERNS
        .iter()
        .filter(|(pat, _)| prod.contains(pat) || compact.contains(pat))
        .map(|(pat, _)| *pat)
        .collect();
    if has_unconfigured_client_tls_call(&compact) {
        hits.push("client_tls_with_config(..., None)");
    }
    hits
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("read_dir") {
        let path = entry.expect("dir entry").path();
        if path.is_dir() {
            if path.file_name().is_some_and(|name| name == "tests") {
                continue;
            }
            collect_rs_files(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name == "tests.rs" || name.ends_with("_tests.rs") {
                continue;
            }
            out.push(path);
        }
    }
}

#[test]
fn no_production_file_bypasses_central_tls_setup() {
    let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let tls_rs = src_dir.join("tls.rs");
    let mut files = Vec::new();
    collect_rs_files(&src_dir, &mut files);
    assert!(!files.is_empty(), "expected Rust source files under src/");

    let mut violations = Vec::new();
    for path in files {
        if path == tls_rs {
            continue;
        }
        let content = std::fs::read_to_string(&path).expect("read source file");
        for hit in scan_production_source(&content) {
            violations.push(format!("{}: forbidden `{hit}`", path.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "production files bypassed crate::tls:\n{}",
        violations.join("\n")
    );
}

#[test]
fn production_source_guard_catches_bypasses_and_ignores_tests_and_comments() {
    assert!(
        scan_production_source("fn f() { let _ = ureq::get(\"https://x\"); }")
            .contains(&"ureq::get(")
    );
    assert!(
        scan_production_source("fn f() { let _ = reqwest::Client::builder(); }")
            .contains(&"reqwest::Client::builder")
    );
    assert!(
        scan_production_source("use reqwest::Client; fn f() { let _ = Client::builder(); }")
            .contains(&"Client::builder(")
    );
    assert!(
        scan_production_source("use reqwest::Client; fn f() { let _ = Client::new(); }")
            .contains(&"Client::new(")
    );
    assert!(
        scan_production_source("use reqwest::Client; fn f() { let _ = Client::default(); }")
            .contains(&"Client::default(")
    );
    assert!(
        scan_production_source("use ureq::Agent; fn f() { let _ = Agent::config_builder(); }")
            .contains(&"Agent::config_builder(")
    );
    assert!(
        scan_production_source(
            "fn f() { let _ = tungstenite::client_tls_with_config(req, tcp, Some(cfg), None); }"
        )
        .contains(&"client_tls_with_config(..., None)")
    );
    assert!(
        scan_production_source(
            "fn f() { let _ = tungstenite::client_tls_with_config(req, tcp, Some({ let x = [1, 2]; cfg }), None); }"
        )
        .contains(&"client_tls_with_config(..., None)")
    );
    assert!(
        scan_production_source("fn f() { let _ = tungstenite::client_tls(req, tcp); }")
            .contains(&"tungstenite::client_tls(")
    );
    assert!(
        scan_production_source(
            "use tungstenite::client_tls; fn f() { let _ = client_tls(req, tcp); }"
        )
        .contains(&"client_tls(")
    );
    assert!(
        scan_production_source("fn f() { let _ = rustls::crypto::ring::default_provider(); }")
            .contains(&"rustls::crypto::ring")
    );
    // `#[cfg(any(test, unix))]` runs in Unix production builds and MUST NOT be stripped.
    assert!(
        scan_production_source(
            r#"
            #[cfg(any(test, unix))]
            fn unix_prod() { let _ = reqwest::Client::new(); }
            "#
        )
        .contains(&"reqwest::Client::new")
    );
    // Character literal `'"'` MUST NOT open a fake string and hide following code.
    assert!(
        scan_production_source(
            r#"
            fn quote_then_bypass(c: char) {
                if c == '"' {
                    let _ = reqwest::Client::builder();
                }
            }
            "#
        )
        .contains(&"reqwest::Client::builder")
    );
    // Comments, string literals, and strictly test-only blocks are ignored.
    assert!(
        scan_production_source(
            r#"
            // ureq::get("https://comment")
            /* reqwest::Client::builder() */
            const DOC: &str = "rustls::crypto::ring::default_provider()";
            #[cfg(test)]
            mod tests {
                fn helper() {
                    let _ = ureq::get("https://test");
                    let _ = reqwest::Client::builder();
                    let _ = tungstenite::client_tls_with_config(req, tcp, None, None);
                }
            }
            #[cfg(all(test, unix))]
            fn unix_test_only() {
                let _ = Client::new();
            }
            "#
        )
        .is_empty()
    );
}

#[test]
fn manifest_lockfile_deny_and_license_packaging_enforce_aws_lc_rs_prefer_pq() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let manifest = std::fs::read_to_string(root.join("Cargo.toml")).expect("read Cargo.toml");
    let deps_section = manifest
        .split("[dependencies]")
        .nth(1)
        .expect("[dependencies]")
        .split("\n[")
        .next()
        .expect("end of [dependencies]");

    let rustls_line = deps_section
        .lines()
        .find(|line| line.trim_start().starts_with("rustls ="))
        .expect("direct rustls dependency in [dependencies]");
    assert!(
        rustls_line.contains("aws_lc_rs") && rustls_line.contains("prefer-post-quantum"),
        "rustls must enable aws_lc_rs and prefer-post-quantum: {rustls_line}"
    );
    assert!(
        !rustls_line.contains("\"ring\"") && !rustls_line.contains("\"fips\""),
        "rustls must not enable ring or fips: {rustls_line}"
    );

    let ureq_line = deps_section
        .lines()
        .find(|line| line.trim_start().starts_with("ureq ="))
        .expect("direct ureq dependency in [dependencies]");
    assert!(
        ureq_line.contains("default-features = false") && ureq_line.contains("rustls-no-provider"),
        "ureq must use default-features = false and rustls-no-provider: {ureq_line}"
    );

    let reqwest_line = deps_section
        .lines()
        .find(|line| line.trim_start().starts_with("reqwest ="))
        .expect("direct reqwest dependency in [dependencies]");
    assert!(
        reqwest_line.contains("default-features = false")
            && reqwest_line.contains("rustls-no-provider"),
        "reqwest must use default-features = false and rustls-no-provider: {reqwest_line}"
    );

    let lockfile = std::fs::read_to_string(root.join("Cargo.lock")).expect("read Cargo.lock");
    assert!(
        !lockfile.contains("\nname = \"aws-lc-fips-sys\"\n"),
        "aws-lc-fips-sys must not appear in apps/cli/Cargo.lock"
    );
    assert!(
        lockfile.contains("\nname = \"aws-lc-rs\"\n")
            && lockfile.contains("\nname = \"aws-lc-sys\"\n"),
        "aws-lc-rs and aws-lc-sys must be locked in apps/cli/Cargo.lock"
    );

    // Every Cargo.lock package block: `rustls` must depend on `aws-lc-rs` and
    // never `ring`. Only `rustls-webpki`'s inactive weak `ring?/alloc` edge
    // may mention `ring` in the lockfile (cargo-deny + `cargo tree -i ring`
    // enforce that `ring` is never enabled in the active feature graph).
    let mut saw_rustls = false;
    for block in lockfile.split("\n[[package]]\n").skip(1) {
        let name = block
            .lines()
            .find_map(|line| line.strip_prefix("name = \"")?.strip_suffix('"'))
            .unwrap_or("");
        let deps = block.split("\ndependencies = [").nth(1).unwrap_or("");
        let deps = deps.split("\n]").next().unwrap_or("");
        let depends_on_ring = deps
            .lines()
            .any(|line| line.trim() == "\"ring\"," || line.trim().starts_with("\"ring "));
        if name == "rustls" {
            saw_rustls = true;
            assert!(
                !depends_on_ring,
                "rustls must not depend on ring in Cargo.lock"
            );
            assert!(
                deps.lines()
                    .any(|line| line.trim().starts_with("\"aws-lc-rs")),
                "rustls must depend on aws-lc-rs in Cargo.lock"
            );
        } else if depends_on_ring {
            assert_eq!(
                name, "rustls-webpki",
                "unexpected package `{name}` depends on ring in Cargo.lock"
            );
        }
    }
    assert!(saw_rustls, "rustls package missing from Cargo.lock");

    let deny = std::fs::read_to_string(root.join("deny.toml")).expect("read deny.toml");
    assert!(
        deny.contains("crate = \"ring\"") && deny.contains("crate = \"aws-lc-fips-sys\""),
        "deny.toml must ban both ring and aws-lc-fips-sys"
    );

    let dist = std::fs::read_to_string(root.join("dist-workspace.toml"))
        .expect("read dist-workspace.toml");
    assert!(
        dist.contains("AWS-LC-LICENSE.txt"),
        "dist-workspace.toml must include AWS-LC-LICENSE.txt in release archives"
    );
    let aws_lc_license =
        std::fs::read_to_string(root.join("AWS-LC-LICENSE.txt")).expect("read AWS-LC-LICENSE.txt");
    assert!(
        aws_lc_license.contains("AWS Libcrypto (AWS-LC)"),
        "AWS-LC-LICENSE.txt must carry the AWS-LC notice text"
    );
}
