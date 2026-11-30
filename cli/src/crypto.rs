use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use blake2::Blake2bMac;
use blake2::digest::Mac;
use blake2::digest::consts::U32;
use chacha20poly1305::aead::{AeadInOut, KeyInit};
use chacha20poly1305::{Tag, XChaCha20Poly1305, XNonce};

use crate::paths::fold_path;

const CTX: &[u8; 8] = b"obsyncv1";
const KEY_CHECK_TEXT: &str = "obsidian-sync-key-check";
const VERSION: u8 = 1;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
pub const OVERHEAD: usize = 1 + NONCE_LEN + TAG_LEN;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct KdfParams {
    pub opslimit: u32,
    pub memlimit: u64,
}

impl KdfParams {
    pub const INTERACTIVE: KdfParams = KdfParams {
        opslimit: 2,
        memlimit: 64 * 1024 * 1024,
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Update,
    Snapshot,
    Blob,
    Meta,
    Awareness,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Update => "update",
            Kind::Snapshot => "snapshot",
            Kind::Blob => "blob",
            Kind::Meta => "meta",
            Kind::Awareness => "awareness",
        }
    }
}

#[derive(Debug)]
pub struct CryptoError(pub &'static str);

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for CryptoError {}

pub fn random_salt() -> [u8; 16] {
    rand::random()
}

pub fn derive_master_key(
    passphrase: &str,
    salt: &[u8],
    kdf: KdfParams,
) -> Result<[u8; 32], CryptoError> {
    if salt.len() != 16 {
        return Err(CryptoError("bad salt length"));
    }
    let m_kib = u32::try_from(kdf.memlimit / 1024).map_err(|_| CryptoError("bad memlimit"))?;
    let params =
        Params::new(m_kib, kdf.opslimit, 1, Some(32)).map_err(|_| CryptoError("bad kdf params"))?;
    let mut out = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut out)
        .map_err(|_| CryptoError("key derivation failed"))?;
    Ok(out)
}

fn kdf_derive(master: &[u8; 32], id: u64) -> [u8; 32] {
    let salt = id.to_le_bytes();
    let mut mac = Blake2bMac::<U32>::new_with_salt_and_personal(Some(master), &salt, CTX)
        .expect("valid blake2 params");
    mac.update(&[]);
    mac.finalize().into_bytes().into()
}

#[derive(Clone)]
pub struct Codec {
    content_key: [u8; 32],
    path_key_key: [u8; 32],
    fixed_nonce: Option<[u8; NONCE_LEN]>,
}

impl Codec {
    pub fn new(master: &[u8; 32]) -> Self {
        Codec {
            content_key: kdf_derive(master, 1),
            path_key_key: kdf_derive(master, 2),
            fixed_nonce: None,
        }
    }

    pub fn with_fixed_nonce(mut self, n: [u8; NONCE_LEN]) -> Self {
        self.fixed_nonce = Some(n);
        self
    }

    fn aad(kind: Kind, id: &str) -> Vec<u8> {
        format!("{}:{}", kind.name(), id).into_bytes()
    }

    fn nonce(&self) -> [u8; NONCE_LEN] {
        self.fixed_nonce.unwrap_or_else(rand::random)
    }

    pub fn seal(&self, kind: Kind, id: &str, data: &[u8]) -> Vec<u8> {
        let mut buf = Vec::with_capacity(data.len() + OVERHEAD);
        buf.extend_from_slice(data);
        self.seal_vec(kind, id, buf)
    }

    /// Encrypts in place. Input is plaintext, output is the full envelope. No second copy of the data.
    pub fn seal_vec(&self, kind: Kind, id: &str, plain: Vec<u8>) -> Vec<u8> {
        let nonce_bytes = self.nonce();
        let nonce = XNonce::from(nonce_bytes);
        let cipher = XChaCha20Poly1305::new((&self.content_key).into());
        let mut body = plain;
        let tag = cipher
            .encrypt_inout_detached(&nonce, &Self::aad(kind, id), body.as_mut_slice().into())
            .expect("encrypt");
        let mut out = Vec::with_capacity(1 + NONCE_LEN + body.len() + TAG_LEN);
        out.push(VERSION);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&body);
        out.extend_from_slice(&tag);
        out
    }

    /// Reads a file into one buffer, hashes the plaintext, and encrypts in place. Peak memory is one copy.
    pub fn seal_file(
        &self,
        kind: Kind,
        id: &str,
        path: &std::path::Path,
    ) -> std::io::Result<(Vec<u8>, String)> {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let mut f = std::fs::File::open(path)?;
        let len = f.metadata()?.len() as usize;
        let mut buf: Vec<u8> = Vec::with_capacity(1 + NONCE_LEN + len + TAG_LEN + 1);
        buf.resize(1 + NONCE_LEN, 0);
        f.read_to_end(&mut buf)?;
        let plain_hash = hex::encode(Sha256::digest(&buf[1 + NONCE_LEN..]));
        let nonce_bytes = self.nonce();
        let nonce = XNonce::from(nonce_bytes);
        let cipher = XChaCha20Poly1305::new((&self.content_key).into());
        let tag = cipher
            .encrypt_inout_detached(
                &nonce,
                &Self::aad(kind, id),
                (&mut buf[1 + NONCE_LEN..]).into(),
            )
            .map_err(|_| std::io::Error::other("encrypt failed"))?;
        buf[0] = VERSION;
        buf[1..1 + NONCE_LEN].copy_from_slice(&nonce_bytes);
        buf.extend_from_slice(&tag);
        Ok((buf, plain_hash))
    }

    pub fn open(&self, kind: Kind, id: &str, data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        self.open_vec(kind, id, data.to_vec())
    }

    /// Decrypts an envelope. Reuses the buffer for the plaintext.
    pub fn open_vec(
        &self,
        kind: Kind,
        id: &str,
        mut data: Vec<u8>,
    ) -> Result<Vec<u8>, CryptoError> {
        if data.len() < OVERHEAD || data[0] != VERSION {
            return Err(CryptoError("bad envelope"));
        }
        let nonce =
            XNonce::try_from(&data[1..1 + NONCE_LEN]).map_err(|_| CryptoError("bad envelope"))?;
        let tag_start = data.len() - TAG_LEN;
        let tag = Tag::try_from(&data[tag_start..]).map_err(|_| CryptoError("bad envelope"))?;
        data.truncate(tag_start);
        data.drain(..1 + NONCE_LEN);
        let cipher = XChaCha20Poly1305::new((&self.content_key).into());
        cipher
            .decrypt_inout_detached(
                &nonce,
                &Self::aad(kind, id),
                data.as_mut_slice().into(),
                &tag,
            )
            .map_err(|_| CryptoError("decryption failed"))?;
        Ok(data)
    }

    pub fn path_key(&self, path: &str) -> String {
        let mut mac =
            Blake2bMac::<U32>::new_with_salt_and_personal(Some(&self.path_key_key), &[], &[])
                .expect("valid blake2 params");
        mac.update(fold_path(path).as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub fn make_key_check(&self) -> String {
        B64.encode(self.seal(Kind::Meta, "key_check", KEY_CHECK_TEXT.as_bytes()))
    }

    pub fn verify_key_check(&self, check: &str) -> bool {
        let Ok(raw) = B64.decode(check) else {
            return false;
        };
        matches!(self.open(Kind::Meta, "key_check", &raw), Ok(t) if t == KEY_CHECK_TEXT.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/vectors/crypto.json"
        );
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    fn hex_of(v: &Value) -> Vec<u8> {
        hex::decode(v.as_str().unwrap()).unwrap()
    }

    fn kind_of(s: &str) -> Kind {
        match s {
            "update" => Kind::Update,
            "snapshot" => Kind::Snapshot,
            "blob" => Kind::Blob,
            "meta" => Kind::Meta,
            _ => Kind::Awareness,
        }
    }

    fn setup() -> (Value, [u8; 32], Codec) {
        let v = vectors();
        let kdf = KdfParams {
            opslimit: v["kdf"]["opslimit"].as_u64().unwrap() as u32,
            memlimit: v["kdf"]["memlimit"].as_u64().unwrap(),
        };
        let master = derive_master_key(
            v["passphrase"].as_str().unwrap(),
            &hex_of(&v["salt_hex"]),
            kdf,
        )
        .unwrap();
        let nonce: [u8; 24] = hex_of(&v["nonce_hex"]).try_into().unwrap();
        let codec = Codec::new(&master).with_fixed_nonce(nonce);
        (v, master, codec)
    }

    #[test]
    fn master_and_subkeys_match() {
        let (v, master, codec) = setup();
        assert_eq!(master.to_vec(), hex_of(&v["master_key_hex"]));
        assert_eq!(codec.content_key.to_vec(), hex_of(&v["content_key_hex"]));
        assert_eq!(codec.path_key_key.to_vec(), hex_of(&v["path_key_key_hex"]));
    }

    #[test]
    fn seals_match_and_open() {
        let (v, _, codec) = setup();
        for s in v["seals"].as_array().unwrap() {
            let kind = kind_of(s["kind"].as_str().unwrap());
            let id = s["id"].as_str().unwrap();
            let plain = hex_of(&s["plaintext_hex"]);
            let env = hex_of(&s["envelope_hex"]);
            assert_eq!(codec.seal(kind, id, &plain), env);
            assert_eq!(codec.open(kind, id, &env).unwrap(), plain);
        }
    }

    #[test]
    fn path_keys_match() {
        let (v, _, codec) = setup();
        for p in v["path_keys"].as_array().unwrap() {
            assert_eq!(
                codec.path_key(p["path"].as_str().unwrap()),
                p["key_hex"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn tamper_and_wrong_aad_fail() {
        let (_, master, _) = setup();
        let codec = Codec::new(&master);
        let mut env = codec.seal(Kind::Update, "abc", b"hello");
        assert!(codec.open(Kind::Snapshot, "abc", &env).is_err());
        assert!(codec.open(Kind::Update, "abd", &env).is_err());
        let last = env.len() - 1;
        env[last] ^= 1;
        assert!(codec.open(Kind::Update, "abc", &env).is_err());
    }

    #[test]
    fn key_check_roundtrip() {
        let (_, master, _) = setup();
        let codec = Codec::new(&master);
        assert!(codec.verify_key_check(&codec.make_key_check()));
        let other = Codec::new(&[9u8; 32]);
        assert!(!other.verify_key_check(&codec.make_key_check()));
    }
}
