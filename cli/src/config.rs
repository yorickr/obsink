use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::engine::Fatal;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pairing {
    pub server: String,
    pub device_id: String,
    pub device_name: String,
    /// `device_key` or `oidc`.
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oidc: Option<OidcCfg>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcCfg {
    pub issuer: String,
    pub client_id: String,
    pub token_endpoint: String,
}

pub const MASTER_KEY: &str = "master.key";
pub const VAULT_PIN: &str = "vault.pin";
pub const DEVICE_KEY: &str = "device.key";
pub const REFRESH_TOKEN: &str = "refresh.token";

pub fn default_config_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("obsink")
}

pub fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("tmp{}", rand::random::<u32>()));
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

pub struct Config {
    pub dir: PathBuf,
}

fn not_ready<T>(message: &str) -> Result<T> {
    Err(Fatal {
        code: 2,
        msg: message.to_string(),
    }
    .into())
}

impl Config {
    pub fn new(dir: Option<PathBuf>) -> Config {
        Config {
            dir: dir.unwrap_or_else(default_config_dir),
        }
    }

    fn pairing_path(&self) -> PathBuf {
        self.dir.join("pairing.json")
    }

    pub fn save_pairing(&self, pairing: &Pairing) -> Result<()> {
        write_private(
            &self.pairing_path(),
            serde_json::to_string_pretty(pairing)?.as_bytes(),
        )
    }

    pub fn pairing(&self) -> Result<Pairing> {
        match std::fs::read_to_string(self.pairing_path()) {
            Ok(pairing_json) => Ok(serde_json::from_str(&pairing_json).context("pairing file is damaged")?),
            Err(_) => not_ready("not paired. Run `obsink pair` or `obsink login` first."),
        }
    }

    // ---------- secrets: OS keyring, or a 0600 file ----------

    fn keyring_entry(&self, name: &str) -> Option<keyring::Entry> {
        if std::env::var_os("OBSINK_NO_KEYRING").is_some() {
            return None;
        }
        let user = format!(
            "{}-{}",
            name.replace('.', "-"),
            &hex::encode(Sha256::digest(self.dir.to_string_lossy().as_bytes()))[..16]
        );
        keyring::Entry::new("obsink", &user).ok()
    }

    /// Stores a secret (`MASTER_KEY`, `DEVICE_KEY`, `REFRESH_TOKEN`) in the keyring,
    /// or in a file with mode 0600 when no keyring exists.
    pub fn store_secret(&self, name: &str, value: &str) -> Result<()> {
        if let Some(entry) = self.keyring_entry(name)
            && entry.set_password(value).is_ok()
            && entry.get_password().ok().as_deref() == Some(value)
        {
            let _ = std::fs::remove_file(self.dir.join(name));
            return Ok(());
        }
        eprintln!(
            "Warning: no OS keyring. The secret is stored in {} (mode 0600).",
            self.dir.join(name).display()
        );
        write_private(&self.dir.join(name), value.as_bytes())
    }

    pub fn clear_secret(&self, name: &str) {
        if let Some(entry) = self.keyring_entry(name) {
            let _ = entry.delete_credential();
        }
        let _ = std::fs::remove_file(self.dir.join(name));
    }

    pub fn secret(&self, name: &str) -> Option<String> {
        self.keyring_entry(name)
            .and_then(|entry| entry.get_password().ok())
            .or_else(|| std::fs::read_to_string(self.dir.join(name)).ok())
            .map(|secret_text| secret_text.trim().to_string())
    }

    pub fn store_master_key(&self, master_key: &[u8; 32]) -> Result<()> {
        self.store_secret(MASTER_KEY, &hex::encode(master_key))
    }

    pub fn vault_pin(&self) -> Option<String> {
        self.secret(VAULT_PIN)
    }

    pub fn store_vault_pin(&self, pin: &str) -> Result<()> {
        self.store_secret(VAULT_PIN, pin)
    }

    pub fn master_key(&self) -> Result<[u8; 32]> {
        let Some(secret_hex) = self.secret(MASTER_KEY) else {
            return not_ready("not unlocked. Run `obsink unlock` first.");
        };
        let key_bytes = hex::decode(secret_hex).context("stored key is damaged")?;
        key_bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("stored key is damaged"))
    }

    // ---------- profiles ----------

    pub fn profile_dir(&self, folder: &Path) -> PathBuf {
        let id = hex::encode(Sha256::digest(folder.to_string_lossy().as_bytes()));
        self.dir.join("state").join(&id[..16])
    }

    pub fn profiles(&self) -> Vec<(PathBuf, PathBuf)> {
        let mut out = Vec::new();
        if let Ok(reader) = std::fs::read_dir(self.dir.join("state")) {
            for entry in reader.flatten() {
                if let Ok(folder_text) = std::fs::read_to_string(entry.path().join("folder.txt")) {
                    out.push((PathBuf::from(folder_text.trim()), entry.path()));
                }
            }
        }
        out
    }

    pub fn profile_for_path(&self, abs: &Path) -> Option<(PathBuf, PathBuf)> {
        self.profiles()
            .into_iter()
            .filter(|(folder, _)| abs.starts_with(folder))
            .max_by_key(|(folder, _)| folder.as_os_str().len())
    }
}

pub struct Lock {
    _f: std::fs::File,
}

/// Takes the folder lock. Returns None when another process holds it.
pub fn try_lock(dir: &Path) -> Result<Option<Lock>> {
    std::fs::create_dir_all(dir)?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(Lock { _f: file })),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    }
}
