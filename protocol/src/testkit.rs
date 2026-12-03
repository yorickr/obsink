//! Helpers for tests that run the real server binary and the mock OIDC issuer.
use crate::stdout::{ISSUER, LISTENING, PAIRING_CODE};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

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
    while let Some(Ok(l)) = lines.next() {
        if let Some(c) = l.strip_prefix(PAIRING_CODE) {
            code = Some(c.to_string());
        }
        if l.starts_with(LISTENING) {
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
/// Builds it from the workspace root above `server_dir` when it is missing.
pub fn issuer(server_dir: &Path) -> Issuer {
    let root = server_dir.join("..");
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("target"));
    let bin = target.join("debug/examples/mock_issuer");
    if !bin.exists() {
        let st = Command::new("cargo")
            .args(["build", "-p", "obsink-server", "--example", "mock_issuer"])
            .current_dir(&root)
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
        .strip_prefix(ISSUER)
        .unwrap()
        .to_string();
    std::mem::forget(lines);
    Issuer { child, url }
}
