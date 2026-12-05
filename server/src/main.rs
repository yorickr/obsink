mod auth;
mod db;
mod http;
mod ws;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post, put};
use db::Db;
use obsink_protocol::frames::Entry;
use obsink_protocol::ids::sha256_hex;
use obsink_protocol::time::{fmt_utc, now_secs, parse_duration};
use obsink_protocol::{routes, stdout};
use rand::random;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU32;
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
        entry: Entry,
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
    pub snapshot_retention: i64,
    pub pairing_ttl_secs: i64,
    pub audit_retention_secs: i64,
    pub audit_max_rows: i64,
}

pub struct AppState {
    pub db: Db,
    pub cfg: Config,
    pub tx: broadcast::Sender<Arc<Event>>,
    pub pair_fails: AtomicU32,
    pub auth: auth::Auth,
    pub blob_lock: tokio::sync::Mutex<()>,
}

impl AppState {
    /// Appends a plaintext audit row for `device` and prunes the table.
    pub fn audit(
        &self,
        device: &str,
        kind: &str,
        doc: Option<&str>,
        seq: Option<i64>,
        size: Option<i64>,
    ) {
        self.audit_row(device, kind, doc, seq, size, None);
    }

    pub fn audit_row(
        &self,
        device: &str,
        kind: &str,
        doc: Option<&str>,
        seq: Option<i64>,
        size: Option<i64>,
        payload: Option<&[u8]>,
    ) {
        let now = now_secs();
        self.db
            .audit_add(now, device, kind, doc, seq, size, payload);
        self.audit_prune();
    }

    pub fn audit_prune(&self) -> usize {
        self.db.audit_prune(
            now_secs(),
            self.cfg.audit_retention_secs,
            self.cfg.audit_max_rows,
        )
    }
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
    db.create_pairing(&sha256_hex(code.as_bytes()), now_secs() + ttl_secs);
    code
}

pub fn router(state: Arc<AppState>) -> Router {
    let limit = obsink_protocol::http::MAX_BLOB_BYTES;
    Router::new()
        .route(routes::HEALTH, get(|| async { "ok" }))
        .route(routes::PAIR, post(http::pair))
        .route(routes::AUTH_CONFIG, get(auth::config))
        .route(routes::AUTH_CHALLENGE, post(auth::challenge))
        .route(routes::AUTH_LOGIN, post(auth::login))
        .route(routes::VAULT, get(http::vault_get).put(http::vault_put))
        .route(routes::INDEX, get(http::index_get))
        .route(
            routes::BLOB_ROUTE,
            put(http::blob_put)
                .get(http::blob_get)
                .head(http::blob_head),
        )
        .route(routes::WS, get(ws::handler))
        .layer(DefaultBodyLimit::max(limit))
        .with_state(state)
}

pub async fn gc_once(state: &AppState) -> usize {
    let _guard = state.blob_lock.lock().await;
    let dead = state.db.gc_blobs(now_secs(), state.cfg.blob_retention_secs);
    let mut gone = Vec::new();
    for h in &dead {
        let path = state.cfg.data.join("blobs").join(h);
        match std::fs::remove_file(&path) {
            Ok(()) => gone.push(h.clone()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => gone.push(h.clone()),
            Err(_) => {}
        }
    }
    state.db.forget_blobs(&gone);
    gone.len()
}

const DB_FILE: &str = "sync.db";
const LOCK_FILE: &str = "server.lock";

fn open_lock(data: &std::path::Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(data.join(LOCK_FILE))
}

fn restore(data: &std::path::Path, backup: &std::path::Path) -> Result<String, String> {
    let lock = open_lock(data).map_err(|e| format!("cannot open lock file: {e}"))?;
    if lock.try_lock().is_err() {
        return Err("a server is running on this data directory. Stop it first.".into());
    }
    let src = backup.join(DB_FILE);
    let tmp = data.join("restore.db.tmp");
    let _ = std::fs::remove_file(&tmp);
    std::fs::copy(&src, &tmp).map_err(|e| format!("cannot read {}: {e}", src.display()))?;
    let src_wal = backup.join(format!("{DB_FILE}-wal"));
    if src_wal.exists() {
        std::fs::copy(&src_wal, data.join("restore.db.tmp-wal"))
            .map_err(|e| format!("cannot read {}: {e}", src_wal.display()))?;
    }
    match Db::open(&tmp) {
        Ok(db) => drop(db),
        Err(e) => {
            for ext in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(data.join(format!("restore.db.tmp{ext}")));
            }
            return Err(format!("{} cannot be opened: {e}", src.display()));
        }
    }
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(data.join(format!("{DB_FILE}{ext}")));
        let _ = std::fs::remove_file(data.join(format!("restore.db.tmp{ext}")));
    }
    std::fs::rename(&tmp, data.join(DB_FILE))
        .map_err(|e| format!("cannot replace database: {e}"))?;
    let blobs = data.join("blobs");
    std::fs::create_dir_all(&blobs).map_err(|e| e.to_string())?;
    if let Ok(rd) = std::fs::read_dir(backup.join("blobs")) {
        for f in rd.flatten() {
            if f.file_type().is_ok_and(|t| t.is_file()) {
                std::fs::copy(f.path(), blobs.join(f.file_name()))
                    .map_err(|e| format!("cannot copy blob {:?}: {e}", f.file_name()))?;
            }
        }
    }
    let db = Db::open(&data.join(DB_FILE)).map_err(|e| e.to_string())?;
    Ok(db.new_epoch())
}

fn backup(db: &Db, data: &std::path::Path, dest: &std::path::Path) -> Result<usize, String> {
    let blobs = dest.join("blobs");
    std::fs::create_dir_all(&blobs)
        .map_err(|e| format!("cannot create {}: {e}", blobs.display()))?;
    db.backup_to(dest)
        .map_err(|e| format!("cannot back up database: {e}"))?;
    let mut copied = 0;
    if let Ok(rd) = std::fs::read_dir(data.join("blobs")) {
        for f in rd.flatten() {
            if !f.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let to = blobs.join(f.file_name());
            if to.exists() {
                continue;
            }
            let tmp = blobs.join(format!("{}.tmp", f.file_name().to_string_lossy()));
            let res = std::fs::copy(f.path(), &tmp)
                .and_then(|_| std::fs::File::open(&tmp)?.sync_all())
                .and_then(|_| std::fs::rename(&tmp, &to));
            if let Err(e) = res {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("cannot copy blob {:?}: {e}", f.file_name()));
            }
            copied += 1;
        }
    }
    std::fs::File::open(&blobs)
        .and_then(|d| d.sync_all())
        .and_then(|_| std::fs::File::open(dest)?.sync_all())
        .map_err(|e| format!("cannot sync {}: {e}", dest.display()))?;
    Ok(copied)
}

fn print_audit(db: &Db, since: i64) {
    for r in db.audit_since(0, since, i64::MAX) {
        let opt = |v: Option<i64>| v.map_or("-".to_string(), |v| v.to_string());
        println!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            r.id,
            fmt_utc(r.time),
            r.device,
            r.kind,
            r.doc.as_deref().unwrap_or("-"),
            opt(r.seq),
            opt(r.size),
            if r.payload.is_some() {
                "<encrypted>"
            } else {
                "-"
            },
        );
    }
}

#[tokio::main]
async fn main() {
    let cfg = Config {
        bind: std::env::var("OBSINK_BIND").unwrap_or_else(|_| "127.0.0.1:8787".into()),
        data: PathBuf::from(std::env::var("OBSINK_DATA").unwrap_or_else(|_| "./data".into())),
        blob_retention_secs: env_num("OBSINK_BLOB_RETENTION_DAYS", 30i64) * 86400,
        gc_interval_secs: env_num("OBSINK_GC_INTERVAL_SECS", 3600u64),
        snapshot_retention: env_num("OBSINK_SNAPSHOT_RETENTION", 20i64),
        pairing_ttl_secs: 900,
        audit_retention_secs: env_num("OBSINK_AUDIT_RETENTION_DAYS", 7i64) * 86400,
        audit_max_rows: env_num("OBSINK_AUDIT_MAX_ROWS", 100_000i64),
    };
    std::fs::create_dir_all(cfg.data.join("blobs")).expect("create data dir");
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [cmd, dir] = args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
        && *cmd == "restore"
    {
        match restore(&cfg.data, std::path::Path::new(dir)) {
            Ok(epoch) => return println!("restored, new epoch {epoch}"),
            Err(e) => {
                eprintln!("error: {e}");
                std::process::exit(1);
            }
        }
    }
    let db = Db::open(&cfg.data.join(DB_FILE)).expect("open database");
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
                db.audit_add(now_secs(), id, "revoke", None, None, None, None);
                return println!("revoked {id}");
            }
            eprintln!("error: no device {id}");
            std::process::exit(1);
        }
        ["backup", dest] => match backup(&db, &cfg.data, std::path::Path::new(dest)) {
            Ok(n) => return println!("backup done, {n} blobs copied"),
            Err(e) => {
                eprintln!("error: {e}");
                std::process::exit(1);
            }
        },
        ["audit"] => return print_audit(&db, 0),
        ["audit", "--since", dur] => match parse_duration(dur) {
            Some(secs) => return print_audit(&db, now_secs() - secs),
            None => {
                eprintln!("error: bad duration {dur}. Use 30s, 15m, 2h or 7d.");
                std::process::exit(2);
            }
        },
        _ => {
            eprintln!(
                "Usage: obsink-server [pairing-code | devices list | devices revoke <id> | restore <backup-dir> | backup <dest> | audit [--since <dur>]]"
            );
            std::process::exit(2);
        }
    }

    let _lock = open_lock(&cfg.data).expect("open lock file");
    if _lock.try_lock().is_err() {
        eprintln!("error: another server runs on this data directory");
        std::process::exit(1);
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
            "{}{}",
            stdout::PAIRING_CODE,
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
        blob_lock: tokio::sync::Mutex::new(()),
    });

    let gc_state = state.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(
                gc_state.cfg.gc_interval_secs,
            ))
            .await;
            let n = gc_once(&gc_state).await;
            if n > 0 {
                println!("gc removed {n} blobs");
            }
            let n = gc_state.audit_prune();
            if n > 0 {
                println!("gc removed {n} audit rows");
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(&state.cfg.bind)
        .await
        .expect("bind");
    println!("{}{}", stdout::LISTENING, state.cfg.bind);
    axum::serve(listener, router(state)).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn gc_and_put_race() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("blobs")).unwrap();
        let (tx, _) = broadcast::channel(8);
        let state = Arc::new(AppState {
            db: Db::open(&dir.path().join("db.sqlite")).unwrap(),
            cfg: Config {
                bind: String::new(),
                data: dir.path().to_path_buf(),
                blob_retention_secs: 0,
                gc_interval_secs: 3600,
                snapshot_retention: 10,
                pairing_ttl_secs: 60,
                audit_retention_secs: 60,
                audit_max_rows: 100,
            },
            tx,
            pair_fails: AtomicU32::new(0),
            auth: auth::Auth::from_env().await.unwrap(),
            blob_lock: tokio::sync::Mutex::new(()),
        });
        let body = b"race".to_vec();
        let hash = sha256_hex(&body);
        let path = dir.path().join("blobs").join(&hash);
        for _ in 0..50 {
            state.db.record_blob(
                &hash,
                body.len() as i64,
                now_secs() - 2 * db::BLOB_GRACE_SECS,
            );
            let (s1, s2, p, h, b) = (
                state.clone(),
                state.clone(),
                path.clone(),
                hash.clone(),
                body.clone(),
            );
            let put = tokio::spawn(async move { http::store_blob(&s1, &p, &h, &b).await.unwrap() });
            let gc = tokio::spawn(async move { gc_once(&s2).await });
            put.await.unwrap();
            gc.await.unwrap();
            assert_eq!(state.db.blob_size(&hash).is_some(), path.exists());
        }
    }
}
