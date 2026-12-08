use obsink_protocol::frames::AuditKind;
use crate::AppState;
use crate::auth::authed;
use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use obsink_protocol::auth::parse_pubkey;
use obsink_protocol::http::{PairReq, PairResp, VaultInfo, VaultInit};
use obsink_protocol::ids::{HASH_HEX, is_hex, sha256_hex};
use obsink_protocol::time::now_secs;
use rand::random;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::Ordering;

type Shared = State<Arc<AppState>>;

pub async fn pair(State(app_state): Shared, Json(req): Json<PairReq>) -> Response {
    if !app_state.auth.device_key {
        return StatusCode::NOT_FOUND.into_response();
    }
    if parse_pubkey(&req.pubkey).is_none() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if app_state.pair_fails.load(Ordering::Relaxed) >= app_state.cfg.pair_max_fails {
        app_state.db.clear_pairings();
        app_state.pair_fails.store(0, Ordering::Relaxed);
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let code = req.code.trim().to_uppercase();
    if !app_state
        .db
        .consume_pairing(&sha256_hex(code.as_bytes()), now_secs())
    {
        app_state.pair_fails.fetch_add(1, Ordering::Relaxed);
        return StatusCode::FORBIDDEN.into_response();
    }
    let id = hex::encode(random::<[u8; 8]>());
    app_state.db.add_device(&id, &req.name, &req.pubkey, now_secs());
    app_state.audit(&id, AuditKind::Pair, None, None, None);
    Json(PairResp { device_id: id }).into_response()
}

pub async fn vault_get(State(app_state): Shared, headers: HeaderMap) -> Response {
    if let Err(denied) = authed(&app_state, &headers) {
        return denied.into_response();
    }
    let info = match app_state.db.vault_get() {
        Some(vault) => VaultInfo {
            initialized: true,
            kdf: serde_json::from_str(&vault.kdf).ok(),
            key_check: Some(vault.key_check),
            salt: Some(vault.salt),
        },
        None => VaultInfo {
            initialized: false,
            kdf: None,
            key_check: None,
            salt: None,
        },
    };
    Json(info).into_response()
}

pub async fn vault_put(
    State(app_state): Shared,
    headers: HeaderMap,
    Json(req): Json<VaultInit>,
) -> StatusCode {
    if let Err(denied) = authed(&app_state, &headers) {
        return denied;
    }
    let vault = crate::db::Vault {
        salt: req.salt,
        kdf: serde_json::to_string(&req.kdf).expect("serializable"),
        key_check: req.key_check,
    };
    if app_state.db.vault_init(&vault) {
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

pub async fn index_get(State(app_state): Shared, headers: HeaderMap, Query(query): Query<IndexQ>) -> Response {
    if let Err(denied) = authed(&app_state, &headers) {
        return denied.into_response();
    }
    let (rev, entries) = app_state.db.index_since(query.after);
    Json(json!({"rev": rev, "entries": entries})).into_response()
}

fn blob_path(app_state: &AppState, content_hash: &str) -> Option<std::path::PathBuf> {
    is_hex(content_hash, HASH_HEX).then(|| app_state.cfg.data.join("blobs").join(content_hash))
}

/// Writes `body` to a temp file, syncs it, renames it to `path`, then syncs the parent directory.
/// On error the temp file is removed.
pub async fn write_blob_durable(path: &std::path::Path, body: &[u8]) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    let tmp = path.with_extension(format!("tmp{}", hex::encode(random::<[u8; 4]>())));
    let written = async {
        let mut file = tokio::fs::File::create(&tmp).await?;
        file.write_all(body).await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&tmp, path).await?;
        if let Some(dir) = path.parent() {
            tokio::fs::File::open(dir).await?.sync_all().await?;
        }
        Ok(())
    }
    .await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    written
}

/// Writes the blob file when it is missing or truncated and records it, under `blob_lock`.
pub async fn store_blob(
    state: &AppState,
    path: &std::path::Path,
    content_hash: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let _guard = state.blob_lock.lock().await;
    let intact = tokio::fs::metadata(path)
        .await
        .map(|meta| meta.len() == body.len() as u64)
        .unwrap_or(false);
    if !intact {
        write_blob_durable(path, body).await?;
    }
    state.db.record_blob(content_hash, body.len() as i64, now_secs());
    Ok(())
}

pub async fn blob_put(
    State(app_state): Shared,
    headers: HeaderMap,
    Path(content_hash): Path<String>,
    body: Bytes,
) -> StatusCode {
    let sess = match authed(&app_state, &headers) {
        Ok(session) => session,
        Err(denied) => return denied,
    };
    let Some(path) = blob_path(&app_state, &content_hash) else {
        return StatusCode::BAD_REQUEST;
    };
    if sha256_hex(&body) != content_hash {
        return StatusCode::BAD_REQUEST;
    }
    if store_blob(&app_state, &path, &content_hash, &body).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    app_state.audit(
        &sess.device,
        AuditKind::BlobPut,
        Some(&content_hash),
        None,
        Some(body.len() as i64),
    );
    StatusCode::NO_CONTENT
}

pub async fn blob_get(State(app_state): Shared, headers: HeaderMap, Path(content_hash): Path<String>) -> Response {
    if let Err(denied) = authed(&app_state, &headers) {
        return denied.into_response();
    }
    let Some(path) = blob_path(&app_state, &content_hash) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(file) = tokio::fs::File::open(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    (
        [(axum::http::header::CONTENT_LENGTH, meta.len())],
        Body::from_stream(tokio_util::io::ReaderStream::new(file)),
    )
        .into_response()
}

pub async fn blob_head(
    State(app_state): Shared,
    headers: HeaderMap,
    Path(content_hash): Path<String>,
) -> StatusCode {
    if let Err(denied) = authed(&app_state, &headers) {
        return denied;
    }
    let Some(path) = blob_path(&app_state, &content_hash) else {
        return StatusCode::BAD_REQUEST;
    };
    let on_disk = tokio::fs::metadata(&path).await.ok().map(|meta| meta.len() as i64);
    if on_disk.is_some() && on_disk == app_state.db.blob_size(&content_hash) {
        StatusCode::OK
    } else {
        StatusCode::NOT_FOUND
    }
}

#[cfg(test)]
mod tests {
    use super::write_blob_durable;

    #[tokio::test]
    async fn write_blob_durable_leaves_only_the_blob() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc");
        write_blob_durable(&path, b"hello").await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
