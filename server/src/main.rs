mod auth;
mod db;
mod http;
mod ws;

use obsink_protocol::frames::AuditKind;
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
    pub pair_max_fails: u32,
    pub max_frame_bytes: usize,
    pub audit_max_page: i64,
    pub max_queued_events: usize,
    pub max_challenges: usize,
    pub challenge_ttl_secs: u64,
}

pub struct AppState {
    pub db: Db,
    pub cfg: Config,
    #[allow(clippy::min_ident_chars)]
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
        kind: AuditKind,
        doc: Option<&str>,
        seq: Option<i64>,
        size: Option<i64>,
    ) {
        self.audit_row(device, kind, doc, seq, size, None);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn audit_row(
        &self,
        device: &str,
        kind: AuditKind,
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
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

pub fn new_pairing_code(db: &Db, ttl_secs: i64) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw: [u8; 10] = random();
    let chars: String = raw
        .iter()
        .map(|byte| ALPHABET[(*byte as usize) % ALPHABET.len()] as char)
        .collect();
    let code = format!("{}-{}", &chars[..5], &chars[5..]);
    db.create_pairing(&sha256_hex(code.as_bytes()), now_secs() + ttl_secs);
    code
}

pub fn router(app_state: Arc<AppState>) -> Router {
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
        .with_state(app_state)
}

pub async fn gc_once(app_state: &AppState) -> usize {
    let _guard = app_state.blob_lock.lock().await;
    let dead = app_state.db.gc_blobs(now_secs(), app_state.cfg.blob_retention_secs);
    let mut gone = Vec::new();
    for content_hash in &dead {
        let path = app_state.cfg.data.join("blobs").join(content_hash);
        match std::fs::remove_file(&path) {
            Ok(()) => gone.push(content_hash.clone()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => gone.push(content_hash.clone()),
            Err(_) => {}
        }
    }
    app_state.db.forget_blobs(&gone);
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
    let lock = open_lock(data).map_err(|error| format!("cannot open lock file: {error}"))?;
    if lock.try_lock().is_err() {
        return Err("a server is running on this data directory. Stop it first.".into());
    }
    let src = backup.join(DB_FILE);
    let tmp = data.join("restore.db.tmp");
    let _ = std::fs::remove_file(&tmp);
    std::fs::copy(&src, &tmp).map_err(|error| format!("cannot read {}: {error}", src.display()))?;
    let src_wal = backup.join(format!("{DB_FILE}-wal"));
    if src_wal.exists() {
        std::fs::copy(&src_wal, data.join("restore.db.tmp-wal"))
            .map_err(|error| format!("cannot read {}: {error}", src_wal.display()))?;
    }
    match Db::open(&tmp) {
        Ok(db) => drop(db),
        Err(error) => {
            for ext in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(data.join(format!("restore.db.tmp{ext}")));
            }
            return Err(format!("{} cannot be opened: {error}", src.display()));
        }
    }
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(data.join(format!("{DB_FILE}{ext}")));
        let _ = std::fs::remove_file(data.join(format!("restore.db.tmp{ext}")));
    }
    std::fs::rename(&tmp, data.join(DB_FILE))
        .map_err(|error| format!("cannot replace database: {error}"))?;
    let blobs = data.join("blobs");
    std::fs::create_dir_all(&blobs).map_err(|error| error.to_string())?;
    if let Ok(reader) = std::fs::read_dir(backup.join("blobs")) {
        for file in reader.flatten() {
            if file.file_type().is_ok_and(|kind| kind.is_file()) {
                std::fs::copy(file.path(), blobs.join(file.file_name()))
                    .map_err(|error| format!("cannot copy blob {:?}: {error}", file.file_name()))?;
            }
        }
    }
    let db = Db::open(&data.join(DB_FILE)).map_err(|error| error.to_string())?;
    Ok(db.new_epoch())
}

fn backup(db: &Db, data: &std::path::Path, dest: &std::path::Path) -> Result<usize, String> {
    let blobs = dest.join("blobs");
    std::fs::create_dir_all(&blobs)
        .map_err(|error| format!("cannot create {}: {error}", blobs.display()))?;
    db.backup_to(dest)
        .map_err(|error| format!("cannot back up database: {error}"))?;
    let mut copied = 0;
    if let Ok(reader) = std::fs::read_dir(data.join("blobs")) {
        for file in reader.flatten() {
            if !file.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let to = blobs.join(file.file_name());
            if to.exists() {
                continue;
            }
            let tmp = blobs.join(format!("{}.tmp", file.file_name().to_string_lossy()));
            let outcome = std::fs::copy(file.path(), &tmp)
                .and_then(|_| std::fs::File::open(&tmp)?.sync_all())
                .and_then(|_| std::fs::rename(&tmp, &to));
            if let Err(error) = outcome {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("cannot copy blob {:?}: {error}", file.file_name()));
            }
            copied += 1;
        }
    }
    std::fs::File::open(&blobs)
        .and_then(|dir| dir.sync_all())
        .and_then(|_| std::fs::File::open(dest)?.sync_all())
        .map_err(|error| format!("cannot sync {}: {error}", dest.display()))?;
    Ok(copied)
}

fn print_audit(db: &Db, since: i64) {
    for row in db.audit_since(0, since, i64::MAX) {
        let opt = |value: Option<i64>| value.map_or("-".to_string(), |value| value.to_string());
        println!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            row.id,
            fmt_utc(row.time),
            row.device,
            row.kind,
            row.doc.as_deref().unwrap_or("-"),
            opt(row.seq),
            opt(row.size),
            if row.payload.is_some() {
                "<encrypted>"
            } else {
                "-"
            },
        );
    }
}

fn load_config() -> Config {
    Config {
        bind: std::env::var("OBSINK_BIND").unwrap_or_else(|_| "127.0.0.1:8787".into()),
        data: PathBuf::from(std::env::var("OBSINK_DATA").unwrap_or_else(|_| "./data".into())),
        blob_retention_secs: env_num("OBSINK_BLOB_RETENTION_DAYS", 30i64) * 86400,
        gc_interval_secs: env_num("OBSINK_GC_INTERVAL_SECS", 3600u64),
        snapshot_retention: env_num("OBSINK_SNAPSHOT_RETENTION", 20i64),
        pairing_ttl_secs: env_num("OBSINK_PAIRING_TTL_SECS", 900i64),
        audit_retention_secs: env_num("OBSINK_AUDIT_RETENTION_DAYS", 7i64) * 86400,
        audit_max_rows: env_num("OBSINK_AUDIT_MAX_ROWS", 100_000i64),
        pair_max_fails: env_num("OBSINK_PAIR_MAX_FAILS", 10u32),
        max_frame_bytes: env_num("OBSINK_MAX_FRAME_MIB", 64usize) * 1024 * 1024,
        audit_max_page: env_num("OBSINK_AUDIT_MAX_PAGE", 5000i64),
        max_queued_events: env_num("OBSINK_MAX_QUEUED_EVENTS", 1000usize),
        max_challenges: env_num("OBSINK_MAX_CHALLENGES", 10_000usize),
        challenge_ttl_secs: env_num("OBSINK_CHALLENGE_TTL_SECS", 30u64),
    }
}

fn fail(message: &str, code: i32) -> ! {
    eprintln!("{message}");
    std::process::exit(code);
}

fn fail_error(error: &dyn std::fmt::Display) -> ! {
    fail(&format!("error: {error}"), 1)
}

fn run_restore(config: &Config, args: &[String]) {
    if let [cmd, dir] = args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
        && *cmd == "restore"
    {
        match restore(&config.data, std::path::Path::new(dir)) {
            Ok(epoch) => println!("restored, new epoch {epoch}"),
            Err(error) => fail_error(&error),
        }
        std::process::exit(0);
    }
}

/// Runs an admin subcommand. Returns false when `args` is empty and the server must start.
fn run_admin(config: &Config, db: &Db, args: &[String]) -> bool {
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        [] => return false,
        ["pairing-code"] => println!("{}", new_pairing_code(db, config.pairing_ttl_secs)),
        ["devices", "list"] => {
            for (id, name, created, method) in db.list_devices() {
                println!("{id}\t{name}\t{}\t{method}", fmt_utc(created));
            }
        }
        ["devices", "revoke", id] => {
            if !db.delete_device(id) {
                fail(&format!("error: no device {id}"), 1);
            }
            db.audit_add(now_secs(), id, AuditKind::Revoke, None, None, None, None);
            println!("revoked {id}");
        }
        ["backup", dest] => match backup(db, &config.data, std::path::Path::new(dest)) {
            Ok(count) => println!("backup done, {count} blobs copied"),
            Err(error) => fail_error(&error),
        },
        ["audit"] => print_audit(db, 0),
        ["audit", "--since", dur] => match parse_duration(dur) {
            Some(secs) => print_audit(db, now_secs() - secs),
            None => fail(
                &format!("error: bad duration {dur}. Use 30s, 15m, 2h or 7d."),
                2,
            ),
        },
        _ => fail(
            "Usage: obsink-server [pairing-code | devices list | devices revoke <id> | restore <backup-dir> | backup <dest> | audit [--since <dur>]]",
            2,
        ),
    }
    true
}

fn spawn_gc(app_state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(app_state.cfg.gc_interval_secs)).await;
            let blobs = gc_once(&app_state).await;
            if blobs > 0 {
                println!("gc removed {blobs} blobs");
            }
            let rows = app_state.audit_prune();
            if rows > 0 {
                println!("gc removed {rows} audit rows");
            }
        }
    });
}

#[tokio::main]
async fn main() {
    let config = load_config();
    std::fs::create_dir_all(config.data.join("blobs")).expect("create data dir");
    let args: Vec<String> = std::env::args().skip(1).collect();
    run_restore(&config, &args);
    let db = Db::open(&config.data.join(DB_FILE)).expect("open database");
    if run_admin(&config, &db, &args) {
        return;
    }

    let lock = open_lock(&config.data).expect("open lock file");
    if lock.try_lock().is_err() {
        fail("error: another server runs on this data directory", 1);
    }
    let auth = match auth::Auth::from_env().await {
        Ok(loaded) => loaded,
        Err(error) => fail_error(&error),
    };
    if auth.device_key {
        println!(
            "{}{}",
            stdout::pairing_code_prefix(config.pairing_ttl_secs),
            new_pairing_code(&db, config.pairing_ttl_secs)
        );
    }
    let (sender, _) = broadcast::channel(1024);
    let app_state = Arc::new(AppState {
        db,
        cfg: config,
        tx: sender,
        pair_fails: AtomicU32::new(0),
        auth,
        blob_lock: tokio::sync::Mutex::new(()),
    });
    spawn_gc(app_state.clone());

    let listener = tokio::net::TcpListener::bind(&app_state.cfg.bind)
        .await
        .expect("bind");
    println!("{}{}", stdout::LISTENING, app_state.cfg.bind);
    axum::serve(listener, router(app_state)).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn gc_and_put_race() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("blobs")).unwrap();
        let (tx, _) = broadcast::channel(8);
        let app_state = Arc::new(AppState {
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
                pair_max_fails: 10,
                max_frame_bytes: 64 * 1024 * 1024,
                audit_max_page: 5000,
                max_queued_events: 1000,
                max_challenges: 10_000,
                challenge_ttl_secs: 30,
            },
            tx,
            pair_fails: AtomicU32::new(0),
            auth: auth::Auth::from_env().await.unwrap(),
            blob_lock: tokio::sync::Mutex::new(()),
        });
        let body = b"race".to_vec();
        let content_hash = sha256_hex(&body);
        let path = dir.path().join("blobs").join(&content_hash);
        for _ in 0..50 {
            app_state.db.record_blob(
                &content_hash,
                body.len() as i64,
                now_secs() - 2 * db::BLOB_GRACE_SECS,
            );
            let (put_state, gc_state, p, h, b) = (
                app_state.clone(),
                app_state.clone(),
                path.clone(),
                content_hash.clone(),
                body.clone(),
            );
            let put = tokio::spawn(async move { http::store_blob(&put_state, &p, &h, &b).await.unwrap() });
            let gc = tokio::spawn(async move { gc_once(&gc_state).await });
            put.await.unwrap();
            gc.await.unwrap();
            assert_eq!(app_state.db.blob_size(&content_hash).is_some(), path.exists());
        }
    }
}
