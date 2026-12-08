//! Helpers for tests that run the real server binary and the mock OIDC issuer.
use crate::stdout::{ISSUER, LISTENING, parse_pairing_code};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use tempfile::TempDir;

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// Starts the server on `port` and waits for the listening line. Returns the pairing code
/// when the server printed one. Returns `None` when the server exits before it listens.
pub fn try_spawn_server(
    bin: &Path,
    data_dir: &Path,
    port: u16,
    env: &[(&str, &str)],
) -> Option<(Child, Option<String>)> {
    let mut child = Command::new(bin)
        .env("OBSINK_DATA", data_dir)
        .env("OBSINK_BIND", format!("127.0.0.1:{port}"))
        .envs(env.iter().copied())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut code = None;
    while let Some(Ok(line)) = lines.next() {
        if let Some(found) = parse_pairing_code(&line) {
            code = Some(found.to_string());
        }
        if line.starts_with(LISTENING) {
            std::mem::forget(lines);
            return Some((child, code));
        }
    }
    let _ = child.wait();
    None
}

/// Starts the server on a free port. The free port can be taken before the server binds it.
/// Then it tries another one, up to 5 times.
pub fn spawn_server(
    bin: &Path,
    data_dir: &Path,
    env: &[(&str, &str)],
) -> (Child, u16, Option<String>) {
    for _ in 0..5 {
        let port = free_port();
        if let Some((child, code)) = try_spawn_server(bin, data_dir, port, env) {
            return (child, port, code);
        }
    }
    panic!("server did not start");
}

/// The target folder of the workspace: `CARGO_TARGET_DIR` or `<root>/target`.
pub fn workspace_target() -> PathBuf {
    std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../target"))
}

/// Runs `cargo <args>` in the workspace root when `bin` does not exist.
pub fn build_if_missing(bin: &Path, args: &[&str]) {
    if bin.exists() {
        return;
    }
    let status = Command::new("cargo")
        .args(args)
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join(".."))
        .status()
        .expect("cargo build");
    assert!(status.success(), "build failed: cargo {args:?}");
}

/// A running server process on its own data folder. It is killed on drop.
pub struct ServerProc {
    child: Option<Child>,
    bin: PathBuf,
    pub port: u16,
    pub data: TempDir,
    /// The pairing code that the server printed at the first start.
    pub code: Option<String>,
}

impl ServerProc {
    pub fn start(bin: &Path, env: &[(&str, &str)]) -> ServerProc {
        let data = tempfile::tempdir().unwrap();
        let (child, port, code) = spawn_server(bin, data.path(), env);
        ServerProc {
            child: Some(child),
            bin: bin.to_path_buf(),
            port,
            data,
            code,
        }
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn admin(&self, args: &[&str]) -> Output {
        Command::new(&self.bin)
            .env("OBSINK_DATA", self.data.path())
            .args(args)
            .output()
            .unwrap()
    }

    pub fn pairing_code(&self) -> String {
        String::from_utf8(self.admin(&["pairing-code"]).stdout)
            .unwrap()
            .trim()
            .to_string()
    }

    pub fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// Starts the server again on the same port and the same data folder.
    pub fn restart(&mut self, env: &[(&str, &str)]) {
        self.stop();
        let (child, _) =
            try_spawn_server(&self.bin, self.data.path(), self.port, env).expect("server exited");
        self.child = Some(child);
    }

    pub fn db_path(&self) -> PathBuf {
        self.data.path().join("sync.db")
    }
}

impl Drop for ServerProc {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn vector_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("vectors")
        .join(name)
}

pub fn load_vector(name: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(vector_path(name)).unwrap()).unwrap()
}

pub fn jstr<'a>(json_value: &'a Value, field_name: &str) -> &'a str {
    json_value[field_name].as_str().unwrap()
}

/// The server env that turns OIDC on for `issuer` and allows the comma separated `subs`.
pub fn oidc_env(issuer: &Issuer, subs: &str) -> Vec<(String, String)> {
    issuer.oidc_env(subs)
}

/// Borrows an owned env list for `ServerProc::start`.
pub fn env_refs(env: &[(String, String)]) -> Vec<(&str, &str)> {
    env.iter().map(|(env_name, env_value)| (env_name.as_str(), env_value.as_str())).collect()
}

pub struct Issuer {
    child: Child,
    pub url: String,
}

impl Issuer {
    pub fn oidc_env(&self, subs: &str) -> Vec<(String, String)> {
        vec![
            ("OBSINK_OIDC_ISSUER".into(), self.url.clone()),
            ("OBSINK_OIDC_CLIENT_ID".into(), "obsink".into()),
            ("OBSINK_OIDC_ALLOWED_SUBS".into(), subs.into()),
        ]
    }
}

impl Drop for Issuer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Starts the mock OpenID Connect issuer from `server/examples/mock_issuer.rs`.
/// Builds it in the workspace root when it is missing.
pub fn issuer() -> Issuer {
    let bin = workspace_target().join("debug/examples/mock_issuer");
    build_if_missing(
        &bin,
        &["build", "-p", "obsink-server", "--example", "mock_issuer"],
    );
    let mut child = Command::new(bin).stdout(Stdio::piped()).spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let url = lines
        .next()
        .unwrap()
        .unwrap()
        .strip_prefix(ISSUER)
        .unwrap()
        .to_string();
    std::mem::forget(lines);
    Issuer { child, url }
}
