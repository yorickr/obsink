pub const HEALTH: &str = "/health";
pub const PAIR: &str = "/pair";
pub const AUTH_CONFIG: &str = "/auth/config";
pub const AUTH_CHALLENGE: &str = "/auth/challenge";
pub const AUTH_LOGIN: &str = "/auth/login";
pub const VAULT: &str = "/vault";
pub const INDEX: &str = "/index";
pub const WS: &str = "/ws";
/// The axum route pattern.
pub const BLOB_ROUTE: &str = "/blob/{hash}";

pub fn blob(content_hash: &str) -> String {
    format!("/blob/{content_hash}")
}
