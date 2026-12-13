//! The keys of the `meta` table and the kinds of the `pending` table in `state.db`.

pub const SCHEMA_VERSION: &str = "schema_version";
pub const CLIENT_ID: &str = "client_id";
pub const INITIALIZED: &str = "initialized";
pub const ENROLLED_AT: &str = "enrolled_ms";
pub const INDEX_REV: &str = "index_rev";
pub const EPOCH: &str = "epoch";
pub const CONN_STATE: &str = "conn_state";
pub const LAST_SYNC_MS: &str = "last_sync_ms";
pub const ALLOWLIST: &str = "allowlist";
pub const PENDING_INDEX_PUT: &str = "index_put";
pub const PENDING_BLOB_UP: &str = "blob_up";

/// The `meta` key of the text that a note file and its doc last agreed on.
pub fn base_key(file: &str) -> String {
    format!("base:{file}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_values() {
        assert_eq!(
            [SCHEMA_VERSION, CLIENT_ID, INITIALIZED, ENROLLED_AT, INDEX_REV],
            ["schema_version", "client_id", "initialized", "enrolled_ms", "index_rev"]
        );
        assert_eq!(
            [EPOCH, CONN_STATE, LAST_SYNC_MS, PENDING_INDEX_PUT, PENDING_BLOB_UP],
            ["epoch", "conn_state", "last_sync_ms", "index_put", "blob_up"]
        );
    }
}
