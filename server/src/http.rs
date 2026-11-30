use crate::proto::is_hex;
use crate::{now, sha256_hex, AppState};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rand::random;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;

type S = State<Arc<AppState>>;

pub fn authed(state: &AppState, headers: &HeaderMap) -> Result<String, StatusCode> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    state.db.device_by_token(&sha256_hex(token.as_bytes())).ok_or(StatusCode::UNAUTHORIZED)
}

#[derive(Deserialize)]
pub struct PairReq {
    code: String,
    name: String,
}

pub async fn pair(State(state): S, Json(req): Json<PairReq>) -> Response {
    if state.pair_fails.load(Ordering::Relaxed) >= 10 {
        state.db.clear_pairings();
        state.pair_fails.store(0, Ordering::Relaxed);
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let code = req.code.trim().to_uppercase();
    if !state.db.consume_pairing(&sha256_hex(code.as_bytes()), now()) {
        state.pair_fails.fetch_add(1, Ordering::Relaxed);
        return StatusCode::FORBIDDEN.into_response();
    }
    let id = hex::encode(random::<[u8; 8]>());
    let token = hex::encode(random::<[u8; 32]>());
    state.db.add_device(&id, &req.name, &sha256_hex(token.as_bytes()), now());
    Json(json!({"device_id": id, "token": token})).into_response()
}

pub async fn vault_get(State(state): S, headers: HeaderMap) -> Response {
    if let Err(c) = authed(&state, &headers) {
        return c.into_response();
    }
    match state.db.vault_get() {
        Some(v) => Json(json!({
            "initialized": true,
            "salt": v.salt,
            "kdf": serde_json::from_str::<Value>(&v.kdf).unwrap_or(Value::Null),
            "key_check": v.key_check,
        }))
        .into_response(),
        None => Json(json!({"initialized": false, "salt": null, "kdf": null, "key_check": null})).into_response(),
    }
}

#[derive(Deserialize)]
pub struct VaultReq {
    salt: String,
    kdf: Value,
    key_check: String,
}

pub async fn vault_put(State(state): S, headers: HeaderMap, Json(req): Json<VaultReq>) -> StatusCode {
    if let Err(c) = authed(&state, &headers) {
        return c;
    }
    let v = crate::db::Vault { salt: req.salt, kdf: req.kdf.to_string(), key_check: req.key_check };
    if state.db.vault_init(&v) {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CONFLICT
    }
}

#[derive(Deserialize)]
pub struct IndexQ {
    #[serde(default)]
    after: i64,
}

pub async fn index_get(State(state): S, headers: HeaderMap, Query(q): Query<IndexQ>) -> Response {
    if let Err(c) = authed(&state, &headers) {
        return c.into_response();
    }
    let (rev, entries) = state.db.index_since(q.after);
    Json(json!({"rev": rev, "entries": entries})).into_response()
}

fn blob_path(state: &AppState, hash: &str) -> Option<std::path::PathBuf> {
    is_hex(hash, 64).then(|| state.cfg.data.join("blobs").join(hash))
}

pub async fn blob_put(State(state): S, headers: HeaderMap, Path(hash): Path<String>, body: Bytes) -> StatusCode {
    if let Err(c) = authed(&state, &headers) {
        return c;
    }
    let Some(path) = blob_path(&state, &hash) else { return StatusCode::BAD_REQUEST };
    if sha256_hex(&body) != hash {
        return StatusCode::BAD_REQUEST;
    }
    if !path.exists() {
        let tmp = path.with_extension(format!("tmp{}", hex::encode(random::<[u8; 4]>())));
        if tokio::fs::write(&tmp, &body).await.is_err() || tokio::fs::rename(&tmp, &path).await.is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
    }
    state.db.record_blob(&hash, body.len() as i64, now());
    StatusCode::NO_CONTENT
}

pub async fn blob_get(State(state): S, headers: HeaderMap, Path(hash): Path<String>) -> Response {
    if let Err(c) = authed(&state, &headers) {
        return c.into_response();
    }
    let Some(path) = blob_path(&state, &hash) else { return StatusCode::BAD_REQUEST.into_response() };
    match tokio::fs::File::open(&path).await {
        Ok(f) => Body::from_stream(tokio_util::io::ReaderStream::new(f)).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

pub async fn blob_head(State(state): S, headers: HeaderMap, Path(hash): Path<String>) -> StatusCode {
    if let Err(c) = authed(&state, &headers) {
        return c;
    }
    match blob_path(&state, &hash) {
        Some(p) if p.exists() => StatusCode::OK,
        Some(_) => StatusCode::NOT_FOUND,
        None => StatusCode::BAD_REQUEST,
    }
}
