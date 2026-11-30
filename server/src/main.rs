mod db;
mod http;
mod proto;
mod ws;

use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post, put};
use axum::Router;
use db::Db;
use rand::random;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::AtomicU32;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

pub enum Event {
    Update { origin: u64, doc: String, seq: i64, data: String },
    Index { origin: u64, entry: proto::Entry },
    Awareness { origin: u64, from: String, data: String },
}

pub struct Config {
    pub bind: String,
    pub data: PathBuf,
    pub blob_retention_secs: i64,
    pub gc_interval_secs: u64,
    pub max_blob_bytes: usize,
    pub snapshot_retention: i64,
    pub pairing_ttl_secs: i64,
}

pub struct AppState {
    pub db: Db,
    pub cfg: Config,
    pub tx: broadcast::Sender<Arc<Event>>,
    pub pair_fails: AtomicU32,
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn env_num<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

pub fn new_pairing_code(state: &AppState) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw: [u8; 10] = random();
    let chars: String = raw.iter().map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char).collect();
    let code = format!("{}-{}", &chars[..5], &chars[5..]);
    state.db.create_pairing(&sha256_hex(code.as_bytes()), now() + state.cfg.pairing_ttl_secs);
    code
}

pub fn router(state: Arc<AppState>) -> Router {
    let limit = state.cfg.max_blob_bytes;
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/pair", post(http::pair))
        .route("/vault", get(http::vault_get).put(http::vault_put))
        .route("/index", get(http::index_get))
        .route("/blob/{hash}", put(http::blob_put).get(http::blob_get).head(http::blob_head))
        .route("/ws", get(ws::handler))
        .layer(DefaultBodyLimit::max(limit))
        .with_state(state)
}

pub fn gc_once(state: &AppState) -> usize {
    let dead = state.db.gc_blobs(now(), state.cfg.blob_retention_secs);
    for h in &dead {
        let _ = std::fs::remove_file(state.cfg.data.join("blobs").join(h));
    }
    dead.len()
}

#[tokio::main]
async fn main() {
    let cfg = Config {
        bind: std::env::var("OBSYNC_BIND").unwrap_or_else(|_| "127.0.0.1:8787".into()),
        data: PathBuf::from(std::env::var("OBSYNC_DATA").unwrap_or_else(|_| "./data".into())),
        blob_retention_secs: env_num("OBSYNC_BLOB_RETENTION_DAYS", 30i64) * 86400,
        gc_interval_secs: env_num("OBSYNC_GC_INTERVAL_SECS", 3600u64),
        max_blob_bytes: env_num("OBSYNC_MAX_BLOB_MB", 256usize) * 1024 * 1024,
        snapshot_retention: env_num("OBSYNC_SNAPSHOT_RETENTION", 20i64),
        pairing_ttl_secs: 900,
    };
    std::fs::create_dir_all(cfg.data.join("blobs")).expect("create data dir");
    let db = Db::open(&cfg.data.join("sync.db")).expect("open database");
    let (tx, _) = broadcast::channel(1024);
    let state = Arc::new(AppState { db, cfg, tx, pair_fails: AtomicU32::new(0) });

    if std::env::args().nth(1).as_deref() == Some("pairing-code") {
        println!("{}", new_pairing_code(&state));
        return;
    }

    println!("pairing code (valid 15 minutes, one use): {}", new_pairing_code(&state));

    let gc_state = state.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(gc_state.cfg.gc_interval_secs)).await;
            let n = gc_once(&gc_state);
            if n > 0 {
                println!("gc removed {n} blobs");
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(&state.cfg.bind).await.expect("bind");
    println!("listening on {}", state.cfg.bind);
    axum::serve(listener, router(state)).await.unwrap();
}
