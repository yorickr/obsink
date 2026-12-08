//! Limits that the CLI and the plugin share.
use std::time::Duration;

/// Updates after the last snapshot at which a client makes a new one.
pub const DEFAULT_COMPACT_AFTER: i64 = 200;
/// Fewest updates for a snapshot of a doc with an old snapshot.
pub const COMPACT_AGED_MIN_CHANGES: i64 = 10;
pub const COMPACT_AGED_AGE: Duration = Duration::from_secs(600);
