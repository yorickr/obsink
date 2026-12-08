//! The synced settings file. The plugin writes it, the CLI only reads it.
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{Result, anyhow, ensure};
use obsink_protocol::mass_delete::MassDeleteRule;
use obsink_protocol::settings::{
    DEFAULT_ALLOWLIST, LARGE_FILE_LIMIT_MIB_DEFAULT, LARGE_FILE_LIMIT_MIB_MAX, SETTINGS_FILE,
};
use serde::Deserialize;

use crate::paths::compile_allowlist;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Settings {
    #[serde(rename = "largeFileLimitMiB")]
    pub large_file_limit_mib: u32,
    pub allowlist: Vec<String>,
    #[serde(rename = "massDelete")]
    pub mass_delete: MassDeleteRule,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            large_file_limit_mib: LARGE_FILE_LIMIT_MIB_DEFAULT,
            allowlist: DEFAULT_ALLOWLIST.map(str::to_string).to_vec(),
            mass_delete: MassDeleteRule::default(),
        }
    }
}

/// One invalid key makes the whole file invalid.
pub fn parse(text: &str) -> Result<Settings> {
    let raw: serde_json::Value = serde_json::from_str(text)?;
    ensure!(raw.is_object(), "not a JSON object");
    ensure!(raw.get("massDelete").is_none_or(serde_json::Value::is_object), "massDelete is not an object");
    let settings: Settings = serde_json::from_value(raw)?;
    ensure!(
        (1..=LARGE_FILE_LIMIT_MIB_MAX).contains(&settings.large_file_limit_mib),
        "largeFileLimitMiB is not from 1 to {LARGE_FILE_LIMIT_MIB_MAX}"
    );
    compile_allowlist(&settings.allowlist)?;
    settings.mass_delete.validate().map_err(|why| anyhow!("massDelete: {why}"))?;
    Ok(settings)
}

pub fn settings_path(config_dir: &str) -> String {
    format!("{config_dir}/{SETTINGS_FILE}")
}

#[derive(Debug, Default)]
pub struct SettingsState {
    pub current: Settings,
    invalid: bool,
}

impl SettingsState {
    /// Reads the file again. A missing file gives the defaults. An invalid one keeps the last valid values.
    /// Returns true when a value changed.
    pub fn reload(&mut self, root: &Path, config_dir: &str) -> bool {
        let path = settings_path(config_dir);
        let read = match std::fs::read_to_string(root.join(&path)) {
            Ok(text) => parse(&text),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Settings::default()),
            Err(error) => Err(error.into()),
        };
        match read {
            Ok(next) => {
                self.invalid = false;
                let changed = self.current != next;
                self.current = next;
                changed
            }
            Err(error) => {
                if !std::mem::replace(&mut self.invalid, true) {
                    tracing::warn!("{path} is not valid, the last valid settings stay: {error:#}");
                }
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use obsink_protocol::envelope;
    use obsink_protocol::http::MAX_BLOB_BYTES;

    fn write(root: &Path, text: &str) {
        std::fs::create_dir_all(root.join("config")).unwrap();
        std::fs::write(root.join(settings_path("config")), text).unwrap();
    }

    #[test]
    fn reload_keeps_the_last_valid_values() {
        let root = tempfile::tempdir().unwrap();
        let mut state = SettingsState::default();
        write(root.path(), r#"{"largeFileLimitMiB": 25}"#);
        assert!(state.reload(root.path(), "config"));
        assert!(!state.reload(root.path(), "config"));
        write(root.path(), r#"{"largeFileLimitMiB": 0}"#);
        assert!(!state.reload(root.path(), "config"));
        assert_eq!(state.current.large_file_limit_mib, 25);
    }

    #[test]
    fn reload_after_a_delete_gives_the_defaults() {
        let root = tempfile::tempdir().unwrap();
        let mut state = SettingsState::default();
        write(root.path(), r#"{"largeFileLimitMiB": 25}"#);
        state.reload(root.path(), "config");
        std::fs::remove_file(root.path().join(settings_path("config"))).unwrap();
        assert!(state.reload(root.path(), "config"));
        assert_eq!(state.current, Settings::default());
    }

    #[test]
    fn a_missing_key_gives_the_default_allowlist() {
        let parsed = parse("{}").unwrap();
        assert_eq!(parsed.allowlist, DEFAULT_ALLOWLIST);
        assert!(compile_allowlist(&parsed.allowlist).is_ok());
    }

    #[test]
    fn the_highest_limit_fits_in_a_blob() {
        let sealed = u64::from(LARGE_FILE_LIMIT_MIB_MAX) * 1024 * 1024 + envelope::OVERHEAD as u64;
        assert!(sealed <= MAX_BLOB_BYTES as u64);
    }
}
