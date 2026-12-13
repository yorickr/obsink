#![allow(dead_code)]
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{BigInt, Text};
use diesel::sqlite::SqliteConnection;
use obsink_protocol::testkit::{ServerProc, build_if_missing, workspace_target};
use serde_json::Value;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

pub const PASS: &str = "test passphrase";

pub fn server_bin() -> PathBuf {
    if let Ok(p) = std::env::var("OBSINK_SERVER_BIN") {
        return PathBuf::from(p);
    }
    let bin = workspace_target().join("debug/obsink-server");
    build_if_missing(&bin, &["build", "-p", "obsink-server"]);
    bin
}

pub struct Server(ServerProc);

impl Deref for Server {
    type Target = ServerProc;

    fn deref(&self) -> &ServerProc {
        &self.0
    }
}

impl DerefMut for Server {
    fn deref_mut(&mut self) -> &mut ServerProc {
        &mut self.0
    }
}

impl Server {
    pub fn start() -> Server {
        Server::start_with(&[])
    }

    pub fn start_with(env: &[(&str, &str)]) -> Server {
        Server(ServerProc::start(&server_bin(), env))
    }

    /// Starts the server again on the same port.
    pub fn restart(&mut self) {
        self.0.restart(&[]);
    }

    pub fn wipe_vault(&self) {
        open_db(self.db_path()).batch_execute("DELETE FROM vault").unwrap();
    }

    /// Copies the data folder. Stop the server first.
    pub fn snapshot(&self) -> tempfile::TempDir {
        let backup = tempfile::tempdir().unwrap();
        copy_dir(self.data.path(), backup.path());
        backup
    }

    /// Replaces the data folder with a snapshot. Stop the server first.
    pub fn restore(&self, backup: &tempfile::TempDir) {
        for e in std::fs::read_dir(self.data.path()).unwrap().flatten() {
            let _ = std::fs::remove_dir_all(e.path()).or_else(|_| std::fs::remove_file(e.path()));
        }
        copy_dir(backup.path(), self.data.path());
    }
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().flatten() {
        let p = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &p);
        } else {
            std::fs::copy(e.path(), p).unwrap();
        }
    }
}

pub fn pair() -> (Server, Dev, Dev) {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let b = Dev::new(&s, "B");
    (s, a, b)
}

pub fn json_eq(a: &str, b: &str) -> bool {
    match (
        serde_json::from_str::<Value>(a),
        serde_json::from_str::<Value>(b),
    ) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// Runs the command with stderr hidden and returns its exit status.
pub fn quiet_status(c: &mut Command) -> ExitStatus {
    c.stderr(Stdio::null()).status().unwrap()
}

/// The Unix permission bits of a file.
#[cfg(unix)]
pub fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

pub fn obsink() -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_obsink"));
    c.env("OBSINK_NO_KEYRING", "1")
        .env("OBSINK_PASSPHRASE", PASS)
        .env_remove("RUST_LOG");
    c
}

pub struct Dev {
    pub name: String,
    pub cfg: tempfile::TempDir,
    pub folder: tempfile::TempDir,
    child: Option<Child>,
    pub log: PathBuf,
    pub url: String,
    pub env: Vec<(String, String)>,
}

impl Dev {
    pub fn new(server: &Server, name: &str) -> Dev {
        let d = Dev::unpaired(server, name);
        assert!(d.pair_status(server).success(), "pair failed");
        assert!(d.unlock_status().success(), "unlock failed");
        d
    }

    pub fn pair_status(&self, server: &Server) -> ExitStatus {
        quiet_status(self.cmd().args([
            "pair",
            "--server",
            &server.url(),
            "--code",
            &server.pairing_code(),
            "--name",
            &self.name,
        ]))
    }

    pub fn unlock_status(&self) -> ExitStatus {
        self.quiet(&["unlock"])
    }

    pub fn quiet(&self, args: &[&str]) -> ExitStatus {
        quiet_status(self.cmd().args(args))
    }

    pub fn wait_contains(&self, rel: &str, needle: &str) {
        wait_for(
            &format!("{rel} contains {needle:?} on {}", self.name),
            T,
            || self.read(rel).is_some_and(|t| t.contains(needle)),
        );
    }

    pub fn expect_file(&self, rel: &str, content: &str) {
        wait_for(&format!("{rel} on {}", self.name), T, || {
            self.read(rel).as_deref() == Some(content)
        });
        assert_eq!(self.read(rel).as_deref(), Some(content));
    }

    pub fn expect_json(&self, rel: &str, json: &str) {
        wait_for(&format!("{rel} on {}", self.name), T, || {
            self.read(rel).is_some_and(|t| json_eq(&t, json))
        });
    }

    pub fn unpaired(server: &Server, name: &str) -> Dev {
        let cfg = tempfile::tempdir().unwrap();
        let log = cfg.path().join("sync.log");
        Dev {
            name: name.into(),
            cfg,
            folder: tempfile::tempdir().unwrap(),
            child: None,
            log,
            url: server.url(),
            env: Vec::new(),
        }
    }

    pub fn cmd(&self) -> Command {
        let mut c = obsink();
        c.args(["--config-dir", self.cfg.path().to_str().unwrap()]);
        for (k, v) in &self.env {
            c.env(k, v);
        }
        c
    }

    pub fn path(&self, rel: &str) -> PathBuf {
        self.folder.path().join(rel)
    }

    pub fn write(&self, rel: &str, content: impl AsRef<[u8]>) {
        let p = self.path(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    pub fn read(&self, rel: &str) -> Option<String> {
        std::fs::read_to_string(self.path(rel)).ok()
    }

    pub fn read_bytes(&self, rel: &str) -> Option<Vec<u8>> {
        std::fs::read(self.path(rel)).ok()
    }

    pub fn exists(&self, rel: &str) -> bool {
        self.path(rel).exists()
    }

    pub fn files(&self) -> Vec<String> {
        fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(base, &p, out);
                } else {
                    out.push(p.strip_prefix(base).unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let mut v = Vec::new();
        walk(self.folder.path(), self.folder.path(), &mut v);
        v.sort();
        v
    }

    pub fn once_status(&self, extra: &[&str]) -> ExitStatus {
        quiet_status(&mut self.once_cmd(extra))
    }

    pub fn once_cmd(&self, extra: &[&str]) -> Command {
        let mut c = self.cmd();
        c.args([
            "sync",
            self.folder.path().to_str().unwrap(),
            "--once",
            "--yes",
        ])
        .args(extra);
        c
    }

    pub fn once(&self) {
        let out = self
            .once_cmd(&[])
            .stderr(Stdio::piped())
            .stdout(Stdio::null())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}: sync --once failed: {:?}\n{}",
            self.name,
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    pub fn start(&mut self) {
        self.start_with(&[]);
    }

    pub fn start_with(&mut self, extra: &[&str]) {
        assert!(self.child.is_none());
        let offset = self.log_text().len();
        self.spawn_sync(extra);
        self.wait_log_after("initial sync done", offset, Duration::from_secs(20));
    }

    pub fn start_offline_ok(&mut self) {
        self.spawn_sync(&[]);
    }

    fn spawn_sync(&mut self, extra: &[&str]) {
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log)
            .unwrap();
        let child = self
            .cmd()
            .args(["sync", self.folder.path().to_str().unwrap(), "--yes"])
            .args(extra)
            .env("RUST_LOG", "obsink=debug")
            .stderr(log)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        self.child = Some(child);
    }

    pub fn pid(&self) -> u32 {
        self.child.as_ref().unwrap().id()
    }

    pub fn log_text(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    pub fn wait_log(&self, needle: &str, timeout: Duration) {
        self.wait_log_after(needle, 0, timeout);
    }

    pub fn wait_log_after(&self, needle: &str, offset: usize, timeout: Duration) {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if self
                .log_text()
                .get(offset..)
                .is_some_and(|t| t.contains(needle))
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!(
            "{}: log never showed {needle:?}:\n{}",
            self.name,
            self.log_text()
        );
    }

    pub fn count_log(&self, needle: &str) -> usize {
        self.log_text().matches(needle).count()
    }

    pub fn stop(&mut self) -> Option<ExitStatus> {
        let mut c = self.child.take()?;
        unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
        let start = Instant::now();
        loop {
            if let Some(st) = c.try_wait().unwrap() {
                return Some(st);
            }
            if start.elapsed() > Duration::from_secs(15) {
                let _ = c.kill();
                return c.wait().ok();
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn kill9(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for Dev {
    fn drop(&mut self) {
        self.kill9();
    }
}

pub fn wait_for(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if f() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for: {what}");
}

pub const T: Duration = Duration::from_secs(15);

pub fn open_db(path: impl AsRef<std::path::Path>) -> SqliteConnection {
    let mut db = SqliteConnection::establish(path.as_ref().to_str().unwrap()).unwrap();
    db.batch_execute("PRAGMA busy_timeout = 5000").unwrap();
    db
}

#[derive(QueryableByName)]
struct IntRow {
    #[diesel(sql_type = BigInt)]
    value: i64,
}

/// Runs a query that returns one integer in the column `value`.
pub fn int(db: &mut SqliteConnection, query: &str) -> i64 {
    sql_query(query).get_result::<IntRow>(db).unwrap().value
}

#[derive(QueryableByName)]
struct TextRow {
    #[diesel(sql_type = Text)]
    value: String,
}

/// Runs a query that returns text in the column `value`.
pub fn texts(db: &mut SqliteConnection, query: &str) -> Vec<String> {
    let rows = sql_query(query).load::<TextRow>(db).unwrap();
    rows.into_iter().map(|row| row.value).collect()
}
