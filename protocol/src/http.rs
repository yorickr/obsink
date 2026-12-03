//! HTTP request and response bodies.
//! Fields of the bodies that the server sends are in alphabetical order. That is the order the
//! server's `json!` maps had, so the JSON bytes do not change.
use serde::{Deserialize, Serialize};

/// Largest sealed blob the server accepts and the clients download.
pub const MAX_BLOB_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairReq {
    pub code: String,
    pub name: String,
    pub pubkey: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairResp {
    pub device_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub memlimit: u64,
    pub opslimit: u32,
}

impl KdfParams {
    pub const INTERACTIVE: KdfParams = KdfParams {
        opslimit: 2,
        memlimit: 64 * 1024 * 1024,
    };
    pub const MIN_OPSLIMIT: u32 = 1;
    pub const MAX_OPSLIMIT: u32 = 16;
    pub const MIN_MEMLIMIT: u64 = 8 * 1024;
    pub const MAX_MEMLIMIT: u64 = 1024 * 1024 * 1024;
    pub const SALT_LEN: usize = 16;

    /// Checks values that the server sent before they go to the key derivation.
    pub fn validate(&self, salt_len: usize) -> Result<(), &'static str> {
        if salt_len != Self::SALT_LEN {
            return Err("server sent a salt of the wrong length");
        }
        if !(Self::MIN_OPSLIMIT..=Self::MAX_OPSLIMIT).contains(&self.opslimit) {
            return Err("server sent kdf opslimit out of range");
        }
        if !(Self::MIN_MEMLIMIT..=Self::MAX_MEMLIMIT).contains(&self.memlimit) {
            return Err("server sent kdf memlimit out of range");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_bounds() {
        let ok = KdfParams::INTERACTIVE;
        assert!(ok.validate(16).is_ok());
        assert!(ok.validate(15).is_err());
        assert!(KdfParams { opslimit: 0, ..ok }.validate(16).is_err());
        assert!(KdfParams { opslimit: 17, ..ok }.validate(16).is_err());
        assert!(
            KdfParams {
                memlimit: 1024,
                ..ok
            }
            .validate(16)
            .is_err()
        );
        assert!(
            KdfParams {
                memlimit: u64::MAX,
                ..ok
            }
            .validate(16)
            .is_err()
        );
        assert!(
            KdfParams {
                memlimit: 1 << 30,
                opslimit: 16
            }
            .validate(16)
            .is_ok()
        );
    }
}

/// `GET /vault`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultInfo {
    pub initialized: bool,
    pub kdf: Option<KdfParams>,
    pub key_check: Option<String>,
    pub salt: Option<String>,
}

/// `PUT /vault`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultInit {
    pub salt: String,
    pub kdf: KdfParams,
    pub key_check: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChallengeReq {
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChallengeResp {
    pub nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case")]
pub enum LoginReq {
    DeviceKey {
        device_id: String,
        nonce: String,
        sig: String,
    },
    Oidc {
        access_token: String,
        device_id: String,
        name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginResp {
    pub expires: i64,
    pub session: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcInfo {
    pub client_id: String,
    pub issuer: String,
    pub scopes: String,
}

/// `GET /auth/config`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthConfig {
    pub methods: Vec<String>,
    pub oidc: Option<OidcInfo>,
}
