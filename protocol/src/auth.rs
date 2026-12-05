//! Device key login: the signed bytes and the public key format.
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};

/// The bytes a device signs: "obsink-auth-v1" || 0x00 || device_id || 0x00 || nonce.
pub fn signed_message(device_id: &str, nonce: &[u8]) -> Vec<u8> {
    [
        b"obsink-auth-v1\0".as_slice(),
        device_id.as_bytes(),
        b"\0",
        nonce,
    ]
    .concat()
}

/// Signs the challenge. Returns the base64 of the 64-byte `r || s` signature.
pub fn sign(signing_key: &SigningKey, device_id: &str, nonce: &[u8]) -> String {
    let signature: Signature = signing_key.sign(&signed_message(device_id, nonce));
    B64.encode(signature.to_bytes())
}

pub fn new_signing_key() -> SigningKey {
    loop {
        if let Ok(signing_key) = SigningKey::from_slice(&rand::random::<[u8; 32]>()) {
            return signing_key;
        }
    }
}

/// Uncompressed SEC1 point, base64.
pub fn pubkey_b64(signing_key: &SigningKey) -> String {
    B64.encode(signing_key.verifying_key().to_sec1_bytes())
}

/// Accepts only an uncompressed SEC1 P-256 point.
pub fn parse_pubkey(b64: &str) -> Option<VerifyingKey> {
    let raw = B64.decode(b64).ok()?;
    if raw.len() != 65 || raw[0] != 4 {
        return None;
    }
    VerifyingKey::from_sec1_bytes(&raw).ok()
}

/// The OpenID Connect discovery document URL of an issuer.
pub fn discovery_url(issuer: &str) -> String {
    format!(
        "{}/.well-known/openid-configuration",
        issuer.trim_end_matches('/')
    )
}
