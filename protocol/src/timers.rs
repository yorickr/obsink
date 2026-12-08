//! Timers that the CLI and the plugin share.
use std::time::Duration;

pub const PING_EVERY: Duration = Duration::from_secs(20);
/// A connection without any message for this long is dead.
pub const DEAD_AFTER: Duration = Duration::from_secs(50);
pub const RECONNECT_BASE: Duration = Duration::from_millis(500);
pub const RECONNECT_CAP: Duration = Duration::from_secs(30);
/// How long a client ignores the file events of its own writes.
pub const SELF_WRITE_TTL: Duration = Duration::from_secs(3);
/// How long a path collision waits for the content of the other file.
pub const COLLISION_WAIT: Duration = Duration::from_secs(30);
/// Waits between download tries of one blob. The last value repeats.
pub const BLOB_RETRY: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
    Duration::from_secs(300),
];
