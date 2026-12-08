//! When a batch of deletes is a mass delete.
use serde::{Deserialize, Serialize};

pub const DEFAULT_FILE_COUNT: u32 = 20;
pub const DEFAULT_PERCENT_MIN_FILES: u32 = 5;
pub const DEFAULT_PERCENT: u32 = 25;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MassDeleteRule {
    pub file_count: u32,
    pub percent_min_files: u32,
    pub percent: u32,
}

impl Default for MassDeleteRule {
    fn default() -> Self {
        MassDeleteRule {
            file_count: DEFAULT_FILE_COUNT,
            percent_min_files: DEFAULT_PERCENT_MIN_FILES,
            percent: DEFAULT_PERCENT,
        }
    }
}

impl MassDeleteRule {
    /// `total` is the number of live files, at least 1.
    pub fn is_mass_delete(&self, count: u64, total: u64) -> bool {
        count > u64::from(self.file_count)
            || count > u64::from(self.percent_min_files)
                && count.saturating_mul(100) > total.saturating_mul(u64::from(self.percent))
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.percent > 100 {
            return Err("percent is more than 100".to_string());
        }
        Ok(())
    }
}
