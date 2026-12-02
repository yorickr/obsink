mod auth;
mod db;
mod http;
mod proto;
mod ws;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post, put};
use db::Db;
use rand::random;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU32;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

pub enum Event {
    Update {
        origin: u64,
        doc: String,
        seq: i64,
        data: String,
    },
    Index {
        origin: u64,
        entry: proto::Entry,
    },
    Awareness {
        origin: u64,
        from: String,
        data: String,
    },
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
    pub auth: auth::Auth,
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn env_num<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

pub fn new_pairing_code(db: &Db, ttl_secs: i64) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw: [u8; 10] = random();
    let chars: String = raw
        .iter()
        .map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char)
        .collect();
    let code = format!("{}-{}", &chars[..5], &chars[5..]);
    db.create_pairing(&sha256_hex(code.as_bytes()), now() + ttl_secs);
    code
}

pub fn router(state: Arc<AppState>) -> Router {
    let limit = state.cfg.max_blob_bytes;
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/pair", post(http::pair))
        .route("/auth/config", get(auth::config))
        .route("/auth/challenge", post(auth::challenge))
        .route("/auth/login", post(auth::login))
        .route("/vault", get(http::vault_get).put(http::vault_put))
        .route("/index", get(http::index_get))
        .route(
            "/blob/{hash}",
            put(http::blob_put)
                .get(http::blob_get)
                .head(http::blob_head),
        )
        .route("/ws", get(ws::handler))
        .layer(DefaultBodyLimit::max(limit))
        .with_state(state)
}

fn fmt_utc(secs: i64) -> String {
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719468;
    let (era, doe) = (z.div_euclid(146097), z.rem_euclid(146097));
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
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
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        [] => {}
        ["pairing-code"] => return println!("{}", new_pairing_code(&db, cfg.pairing_ttl_secs)),
        ["devices", "list"] => {
            for (id, name, created, method) in db.list_devices() {
                println!("{id}\t{name}\t{}\t{method}", fmt_utc(created));
            }
            return;
        }
        ["devices", "revoke", id] => {
            if db.delete_device(id) {
                return println!("revoked {id}");
            }
            eprintln!("error: no device {id}");
            std::process::exit(1);
        }
        _ => {
            eprintln!("usage: obsync-server [pairing-code | devices list | devices revoke <id>]");
            std::process::exit(2);
        }
    }

    let auth = match auth::Auth::from_env().await {
        Ok(a) => a,
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1);
        }
    };
    if auth.device_key {
        println!(
            "pairing code (valid 15 minutes, one use): {}",
            new_pairing_code(&db, cfg.pairing_ttl_secs)
        );
    }
    let (tx, _) = broadcast::channel(1024);
    let state = Arc::new(AppState {
        db,
        cfg,
        tx,
        pair_fails: AtomicU32::new(0),
        auth,
    });

    let gc_state = state.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(
                gc_state.cfg.gc_interval_secs,
            ))
            .await;
            let n = gc_once(&gc_state);
            if n > 0 {
                println!("gc removed {n} blobs");
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(&state.cfg.bind)
        .await
        .expect("bind");
    println!("listening on {}", state.cfg.bind);
    axum::serve(listener, router(state)).await.unwrap();
}
