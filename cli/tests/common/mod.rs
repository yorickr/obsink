#![allow(dead_code)]
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

pub const PASS: &str = "test passphrase";

pub fn server_bin() -> PathBuf {
    if let Ok(p) = std::env::var("OBSYNC_SERVER_BIN") {
        return PathBuf::from(p);
    }
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../server");
    let bin = dir.join("target/debug/obsync-server");
    if !bin.exists() {
        let st = Command::new("cargo")
            .arg("build")
            .current_dir(&dir)
            .status()
            .expect("cargo build server");
        assert!(st.success(), "server build failed");
    }
    bin
}

pub struct Issuer {
    child: Child,
    pub url: String,
}

impl Drop for Issuer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Starts the mock OpenID Connect issuer from `server/examples/mock_issuer.rs`.
pub fn issuer() -> Issuer {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../server");
    let bin = dir.join("target/debug/examples/mock_issuer");
    if !bin.exists() {
        let st = Command::new("cargo")
            .args(["build", "--example", "mock_issuer"])
            .current_dir(&dir)
            .status()
            .expect("cargo build mock issuer");
        assert!(st.success(), "mock issuer build failed");
    }
    let mut child = Command::new(bin).stdout(Stdio::piped()).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let url = lines
        .next()
        .unwrap()
        .unwrap()
        .strip_prefix("issuer ")
        .unwrap()
        .to_string();
    std::mem::forget(lines);
    Issuer { child, url }
}

pub struct Server {
    child: Option<Child>,
    pub port: u16,
    pub data: tempfile::TempDir,
    bin: PathBuf,
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

impl Server {
    pub fn start() -> Server {
        Server::start_with(&[])
    }

    pub fn start_with(env: &[(&str, &str)]) -> Server {
        let bin = server_bin();
        let data = tempfile::tempdir().unwrap();
        let port = free_port();
        let mut s = Server {
            child: None,
            port,
            data,
            bin,
        };
        // The free port can be taken before the server binds it. Then try another one.
        for _ in 0..5 {
            if s.try_spawn(env) {
                return s;
            }
            s.port = free_port();
        }
        panic!("server did not start");
    }

    fn spawn(&mut self, env: &[(&str, &str)]) {
        assert!(self.try_spawn(env), "server exited");
    }

    fn try_spawn(&mut self, env: &[(&str, &str)]) -> bool {
        let mut cmd = Command::new(&self.bin);
        cmd.env("OBSYNC_DATA", self.data.path())
            .env("OBSYNC_BIND", format!("127.0.0.1:{}", self.port))
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        while let Some(Ok(l)) = lines.next() {
            if l.starts_with("listening") {
                std::mem::forget(lines);
                self.child = Some(child);
                return true;
            }
        }
        let _ = child.wait();
        false
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn code(&self) -> String {
        let out = Command::new(&self.bin)
            .arg("pairing-code")
            .env("OBSYNC_DATA", self.data.path())
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    pub fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    pub fn restart(&mut self) {
        self.stop();
        self.spawn(&[]);
    }

    pub fn db_path(&self) -> PathBuf {
        self.data.path().join("sync.db")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn obsync() -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_obsync"));
    c.env("OBSYNC_NO_KEYRING", "1")
        .env("OBSYNC_PASSPHRASE", PASS)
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
        let st = obsync()
            .args([
                "--config-dir",
                d.cfg.path().to_str().unwrap(),
                "pair",
                "--server",
                &server.url(),
                "--code",
                &server.code(),
                "--name",
                name,
            ])
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(st.success(), "pair failed");
        let st = obsync()
            .args(["--config-dir", d.cfg.path().to_str().unwrap(), "unlock"])
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(st.success(), "unlock failed");
        d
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
        let mut c = obsync();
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
        self.once_cmd(extra).stderr(Stdio::null()).status().unwrap()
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
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log)
            .unwrap();
        let child = self
            .cmd()
            .args(["sync", self.folder.path().to_str().unwrap(), "--yes"])
            .args(extra)
            .env("RUST_LOG", "obsync=debug")
            .stderr(log)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        self.child = Some(child);
        self.wait_log_after("initial sync done", offset, Duration::from_secs(20));
    }

    pub fn start_offline_ok(&mut self) {
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log)
            .unwrap();
        let child = self
            .cmd()
            .args(["sync", self.folder.path().to_str().unwrap(), "--yes"])
            .env("RUST_LOG", "obsync=debug")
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
