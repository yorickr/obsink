use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::auth::{sign, signed_message};
use p256::ecdsa::signature::Verifier;
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use serde_json::{Value, json};

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/auth.json");

fn load() -> Value {
    serde_json::from_str(&std::fs::read_to_string(PATH).unwrap()).unwrap()
}

fn b64e(d: &[u8]) -> String {
    B64.encode(d)
}

fn b64d(s: &str) -> Result<Vec<u8>, base64::DecodeError> {
    B64.decode(s)
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap()
}

/// Rewrites `protocol/vectors/auth.json`. P-256 signing here is deterministic (RFC 6979),
/// so the output is the same on each run.
#[test]
fn write_auth() {
    if std::env::var("OBSINK_WRITE_VECTORS").is_err() {
        return;
    }
    let priv_bytes: Vec<u8> = (1..=32).collect();
    let key = SigningKey::from_slice(&priv_bytes).unwrap();
    let device_id = "0123456789abcdef";
    let nonce: Vec<u8> = (0..32).map(|i| 0xa0 + i).collect();
    let sig = b64d(&sign(&key, device_id, &nonce)).unwrap();
    let mut bad = sig.clone();
    bad[63] ^= 0x01;
    let v = json!({
        "private_key_hex": hex::encode(&priv_bytes),
        "pubkey": b64e(&key.verifying_key().to_sec1_bytes()),
        "device_id": device_id,
        "nonce": b64e(&nonce),
        "message_hex": hex::encode(signed_message(device_id, &nonce)),
        "sig": b64e(&sig),
        "tampered_sig": b64e(&bad),
    });
    std::fs::write(PATH, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
}

#[test]
fn auth_vectors_verify_with_p256() {
    let v = load();
    let nonce = b64d(s(&v, "nonce")).unwrap();
    let msg = signed_message(s(&v, "device_id"), &nonce);
    assert_eq!(hex::encode(&msg), s(&v, "message_hex"));
    let pk = b64d(s(&v, "pubkey")).unwrap();
    assert_eq!(pk.len(), 65);
    let vk = VerifyingKey::from_sec1_bytes(&pk).unwrap();
    let sig = Signature::from_slice(&b64d(s(&v, "sig")).unwrap()).unwrap();
    assert!(vk.verify(&msg, &sig).is_ok());
    let bad = Signature::from_slice(&b64d(s(&v, "tampered_sig")).unwrap()).unwrap();
    assert!(vk.verify(&msg, &bad).is_err());
    let key = SigningKey::from_slice(&hex::decode(s(&v, "private_key_hex")).unwrap()).unwrap();
    assert_eq!(key.verifying_key(), &vk);
    assert_eq!(sign(&key, s(&v, "device_id"), &nonce), s(&v, "sig"));
}
