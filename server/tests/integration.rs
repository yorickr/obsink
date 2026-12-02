use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, Text, Transact, Update};

struct Server {
    child: Child,
    port: u16,
    code: Option<String>,
    dir: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

const BIN: &str = env!("CARGO_BIN_EXE_obsync-server");

fn start() -> Server {
    start_with(&[])
}

fn start_with(env: &[(&str, &str)]) -> Server {
    let dir = tempfile::tempdir().unwrap();
    // The free port can be taken before the server binds it. Then try another one.
    for _ in 0..5 {
        let port = free_port();
        let mut child = Command::new(BIN)
            .env("OBSYNC_DATA", dir.path())
            .env("OBSYNC_BIND", format!("127.0.0.1:{port}"))
            .envs(env.iter().copied())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut code = None;
        while let Some(Ok(l)) = lines.next() {
            if let Some(c) = l.strip_prefix("pairing code (valid 15 minutes, one use): ") {
                code = Some(c.to_string());
            }
            if l.starts_with("listening") {
                std::mem::forget(lines);
                return Server {
                    child,
                    port,
                    code,
                    dir,
                };
            }
        }
        let _ = child.wait();
    }
    panic!("server did not start");
}

struct Dev {
    id: String,
    key: SigningKey,
}

fn new_key() -> SigningKey {
    loop {
        if let Ok(k) = SigningKey::from_slice(&rand::random::<[u8; 32]>()) {
            return k;
        }
    }
}

fn pubkey(k: &SigningKey) -> String {
    B64.encode(k.verifying_key().to_sec1_bytes())
}

fn msg(device_id: &str, nonce: &[u8]) -> Vec<u8> {
    [
        b"obsync-auth-v1\0".as_slice(),
        device_id.as_bytes(),
        b"\0",
        nonce,
    ]
    .concat()
}

impl Server {
    fn http(&self, p: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, p)
    }

    fn admin(&self, args: &[&str]) -> std::process::Output {
        Command::new(BIN)
            .env("OBSYNC_DATA", self.dir.path())
            .args(args)
            .output()
            .unwrap()
    }

    async fn pair_dev(&self, name: &str) -> Dev {
        let key = new_key();
        let code = match &self.code {
            Some(c) if name == "a" => c.clone(),
            _ => String::from_utf8(self.admin(&["pairing-code"]).stdout)
                .unwrap()
                .trim()
                .to_string(),
        };
        let r = reqwest::Client::new()
            .post(self.http("/pair"))
            .json(&json!({"code": code, "name": name, "pubkey": pubkey(&key)}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        Dev {
            id: r.json::<Value>().await.unwrap()["device_id"]
                .as_str()
                .unwrap()
                .to_string(),
            key,
        }
    }

    async fn challenge(&self, device_id: &str) -> String {
        let r = reqwest::Client::new()
            .post(self.http("/auth/challenge"))
            .json(&json!({"device_id": device_id}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        r.json::<Value>().await.unwrap()["nonce"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn login_raw(&self, body: Value) -> reqwest::Response {
        reqwest::Client::new()
            .post(self.http("/auth/login"))
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn key_login(&self, id: &str, key: &SigningKey, nonce: &str) -> reqwest::Response {
        let sig: Signature = key.sign(&msg(id, &B64.decode(nonce).unwrap()));
        self.login_raw(json!({"method": "device_key", "device_id": id, "nonce": nonce, "sig": B64.encode(sig.to_bytes())}))
            .await
    }

    async fn login(&self, d: &Dev) -> String {
        let nonce = self.challenge(&d.id).await;
        let r = self.key_login(&d.id, &d.key, &nonce).await;
        assert_eq!(r.status(), 200);
        r.json::<Value>().await.unwrap()["session"]
            .as_str()
            .unwrap()
            .to_string()
    }

    /// Pairs a new device and returns a session for it.
    async fn pair(&self, name: &str) -> String {
        let d = self.pair_dev(name).await;
        self.login(&d).await
    }

    async fn vault_status(&self, session: &str) -> u16 {
        reqwest::Client::new()
            .get(self.http("/vault"))
            .bearer_auth(session)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(s: &Server, session: &str) -> Ws {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/ws", s.port))
        .await
        .unwrap();
    ws.send(Message::text(
        json!({"t": "auth", "session": session}).to_string(),
    ))
    .await
    .unwrap();
    let m = recv(&mut ws).await;
    assert_eq!(m["t"], "ready");
    ws
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timeout")
            .unwrap()
            .unwrap();
        if let Message::Text(t) = m {
            return serde_json::from_str(&t).unwrap();
        }
    }
}

const DOC: &str = "0123456789abcdef0123456789abcdef";

fn edit(doc: &Doc, at: u32, s: &str) -> Vec<u8> {
    let t = doc.get_or_insert_text("t");
    let mut txn = doc.transact_mut();
    t.insert(&mut txn, at, s);
    txn.encode_update_v1()
}

fn apply(doc: &Doc, data: &str) {
    let u = Update::decode_v1(&B64.decode(data).unwrap()).unwrap();
    doc.transact_mut().apply_update(u).unwrap();
}

fn text(doc: &Doc) -> String {
    let t = doc.get_or_insert_text("t");
    t.get_string(&doc.transact())
}

#[tokio::test]
async fn two_clients_converge_through_server() {
    let s = start();
    let ta = s.pair("a").await;
    let tb = s.pair("b").await;
    let (mut a, mut b) = (connect(&s, &ta).await, connect(&s, &tb).await);
    let (da, db) = (Doc::new(), Doc::new());

    let u = edit(&da, 0, "hello");
    send(
        &mut a,
        json!({"t": "push", "id": "1", "doc": DOC, "data": B64.encode(&u)}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    let m = recv(&mut b).await;
    assert_eq!(m["t"], "update");
    apply(&db, m["data"].as_str().unwrap());
    assert_eq!(text(&db), "hello");

    let ua = edit(&da, 0, "A:");
    let ub = edit(&db, 5, ":B");
    send(
        &mut a,
        json!({"t": "push", "id": "2", "doc": DOC, "data": B64.encode(&ua)}),
    )
    .await;
    send(
        &mut b,
        json!({"t": "push", "id": "3", "doc": DOC, "data": B64.encode(&ub)}),
    )
    .await;
    for (i, ws) in [&mut a, &mut b].into_iter().enumerate() {
        let mut got_ack = false;
        let mut got_update = false;
        while !(got_ack && got_update) {
            let m = recv(ws).await;
            match m["t"].as_str().unwrap() {
                "ack" => got_ack = true,
                "update" => {
                    got_update = true;
                    let d = if i == 0 { &da } else { &db };
                    apply(d, m["data"].as_str().unwrap());
                }
                t => panic!("unexpected {t}"),
            }
        }
    }
    assert_eq!(text(&da), "A:hello:B");
    assert_eq!(text(&da), text(&db));
}

#[tokio::test]
async fn reconnect_after_offline_edits() {
    let s = start();
    let ta = s.pair("a").await;
    let tb = s.pair("b").await;
    let mut a = connect(&s, &ta).await;
    let (da, db) = (Doc::new(), Doc::new());

    let mut b = connect(&s, &tb).await;
    send(
        &mut a,
        json!({"t": "push", "id": "1", "doc": DOC, "data": B64.encode(edit(&da, 0, "one"))}),
    )
    .await;
    recv(&mut a).await;
    let m = recv(&mut b).await;
    apply(&db, m["data"].as_str().unwrap());
    let cursor = m["seq"].as_i64().unwrap();
    drop(b);

    send(
        &mut a,
        json!({"t": "push", "id": "2", "doc": DOC, "data": B64.encode(edit(&da, 3, " two"))}),
    )
    .await;
    recv(&mut a).await;
    let offline = edit(&db, 3, " B-offline");

    let mut b = connect(&s, &tb).await;
    send(&mut b, json!({"t": "pull", "doc": DOC, "after": cursor})).await;
    loop {
        let m = recv(&mut b).await;
        match m["t"].as_str().unwrap() {
            "update" => apply(&db, m["data"].as_str().unwrap()),
            "synced" => break,
            t => panic!("unexpected {t}"),
        }
    }
    assert!(text(&db).contains("two") && text(&db).contains("B-offline"));
    send(
        &mut b,
        json!({"t": "push", "id": "3", "doc": DOC, "data": B64.encode(&offline)}),
    )
    .await;
    recv(&mut b).await;
    let m = recv(&mut a).await;
    apply(&da, m["data"].as_str().unwrap());
    assert_eq!(text(&da), text(&db));
    assert!(text(&da).contains("B-offline") && text(&da).contains("two"));
}

#[tokio::test]
async fn compaction_serves_snapshot_then_tail() {
    let s = start();
    let ta = s.pair("a").await;
    let mut a = connect(&s, &ta).await;
    let da = Doc::new();
    for i in 0..4 {
        let at = text(&da).len() as u32;
        send(&mut a, json!({"t": "push", "id": "p", "doc": DOC, "data": B64.encode(edit(&da, at, &format!("{i}")))})).await;
        recv(&mut a).await;
    }
    let full = da
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    send(
        &mut a,
        json!({"t": "snapshot", "id": "s", "doc": DOC, "upto": 3, "data": B64.encode(&full)}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");

    let mut b = connect(&s, &s.pair("b").await).await;
    send(&mut b, json!({"t": "pull", "doc": DOC, "after": 0})).await;
    let db = Doc::new();
    let mut kinds = vec![];
    loop {
        let m = recv(&mut b).await;
        let t = m["t"].as_str().unwrap().to_string();
        if t == "synced" {
            break;
        }
        if t == "snapshot" {
            assert_eq!(m["upto"], 3);
        } else {
            assert_eq!(m["seq"], 4);
        }
        apply(&db, m["data"].as_str().unwrap());
        kinds.push(t);
    }
    assert_eq!(kinds, vec!["snapshot", "update"]);
    assert_eq!(text(&db), "0123");

    send(&mut b, json!({"t": "versions", "id": "v", "doc": DOC})).await;
    let v = recv(&mut b).await;
    assert_eq!(v["list"][0]["upto"], 3);
}

#[tokio::test]
async fn blobs_verify_hash_and_auth() {
    let s = start();
    let token = s.pair("a").await;
    let c = reqwest::Client::new();
    let body = b"attachment bytes".to_vec();
    let hash = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&body))
    };
    let url = s.http(&format!("/blob/{hash}"));
    assert_eq!(
        c.put(&url)
            .body(body.clone())
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let bad = s.http(&format!("/blob/{}", "0".repeat(64)));
    assert_eq!(
        c.put(&bad)
            .bearer_auth(&token)
            .body(body.clone())
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        c.put(&url)
            .bearer_auth(&token)
            .body(body.clone())
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    assert_eq!(
        c.head(&url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        c.get(&url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .to_vec(),
        body
    );
    assert_eq!(
        c.get(&bad)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
}

#[tokio::test]
async fn index_conflict_and_broadcast() {
    let s = start();
    let (ta, tb) = (s.pair("a").await, s.pair("b").await);
    let (mut a, mut b) = (connect(&s, &ta).await, connect(&s, &tb).await);
    let entry = |file: &str, key: &str| json!({"file": file.repeat(32), "type": "note", "path_key": key.repeat(64), "meta": "AAEC", "blob": null, "deleted": false});
    send(
        &mut a,
        json!({"t": "index_put", "id": "1", "entry": entry("a", "1")}),
    )
    .await;
    assert_eq!(recv(&mut a).await["rev"], 1);
    assert_eq!(recv(&mut b).await["entry"]["rev"], 1);
    send(
        &mut b,
        json!({"t": "index_put", "id": "2", "entry": entry("b", "1")}),
    )
    .await;
    let r = recv(&mut b).await;
    assert_eq!(r["t"], "reject");
    assert_eq!(r["reason"], "path_conflict");
    send(&mut b, json!({"t": "index_pull", "after": 0})).await;
    let m = recv(&mut b).await;
    assert_eq!(m["entries"].as_array().unwrap().len(), 1);
}

async fn closed(ws: &mut Ws) -> bool {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Err(_) => return false,
            Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => return true,
            Ok(Some(Ok(_))) => continue,
        }
    }
}

async fn ws_auth_closes(s: &Server, session: &str) -> bool {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/ws", s.port))
        .await
        .unwrap();
    ws.send(Message::text(
        json!({"t": "auth", "session": session}).to_string(),
    ))
    .await
    .unwrap();
    closed(&mut ws).await
}

#[tokio::test]
async fn bad_session_is_closed() {
    let s = start();
    assert!(ws_auth_closes(&s, "nope").await);
}

#[tokio::test]
async fn device_key_session_works_on_http_and_ws() {
    let s = start();
    let r = reqwest::get(s.http("/auth/config"))
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(r, json!({"methods": ["device_key"], "oidc": null}));
    let d = s.pair_dev("a").await;
    let session = s.login(&d).await;
    assert_eq!(session.len(), 64);
    assert_eq!(s.vault_status(&session).await, 200);
    assert_eq!(s.vault_status("0".repeat(64).as_str()).await, 401);
    let mut ws = connect(&s, &session).await;
    send(&mut ws, json!({"t": "ping"})).await;
    assert_eq!(recv(&mut ws).await["t"], "pong");
    let out = String::from_utf8(s.admin(&["devices", "list"]).stdout).unwrap();
    assert!(
        out.contains(&d.id) && out.contains("\ta\t") && out.contains("device_key"),
        "{out}"
    );
}

#[tokio::test]
async fn pair_rejects_a_bad_pubkey() {
    let s = start();
    let r = reqwest::Client::new()
        .post(s.http("/pair"))
        .json(&json!({"code": s.code, "name": "a", "pubkey": B64.encode([4u8; 65])}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 400);
}

#[tokio::test]
async fn reused_nonce_fails() {
    let s = start();
    let d = s.pair_dev("a").await;
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 200);
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
}

#[tokio::test]
async fn expired_nonce_fails() {
    let s = start();
    let d = s.pair_dev("a").await;
    let nonce = s.challenge(&d.id).await;
    tokio::time::sleep(Duration::from_secs(31)).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
}

#[tokio::test]
async fn signature_from_another_device_key_fails() {
    let s = start();
    let a = s.pair_dev("a").await;
    let b = s.pair_dev("b").await;
    let nonce = s.challenge(&a.id).await;
    let r = s.key_login(&a.id, &b.key, &nonce).await;
    assert_eq!(r.status(), 401);
    let body = r.text().await.unwrap();
    let nonce = s.challenge(&a.id).await;
    let r = s.key_login(&b.id, &b.key, &nonce).await;
    assert_eq!(r.status(), 401);
    assert_eq!(r.text().await.unwrap(), body);
}

#[tokio::test]
async fn unknown_device_gets_a_nonce_and_then_fails() {
    let s = start();
    let key = new_key();
    let nonce = s.challenge("ffffffffffffffff").await;
    assert_eq!(B64.decode(&nonce).unwrap().len(), 32);
    assert_eq!(
        s.key_login("ffffffffffffffff", &key, &nonce).await.status(),
        401
    );
}

#[tokio::test]
async fn expired_session_gives_401_and_closes_ws() {
    let s = start_with(&[("OBSYNC_SESSION_TTL_SECS", "2")]);
    let session = s.pair("a").await;
    let mut ws = connect(&s, &session).await;
    assert_eq!(s.vault_status(&session).await, 200);
    tokio::time::sleep(Duration::from_millis(2300)).await;
    assert_eq!(s.vault_status(&session).await, 401);
    assert!(closed(&mut ws).await);
    assert!(ws_auth_closes(&s, &session).await);
}

#[tokio::test]
async fn reauth_keeps_ws_open_past_expiry() {
    let s = start_with(&[("OBSYNC_SESSION_TTL_SECS", "2")]);
    let d = s.pair_dev("a").await;
    let mut ws = connect(&s, &s.login(&d).await).await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let fresh = s.login(&d).await;
    send(&mut ws, json!({"t": "reauth", "session": fresh})).await;
    let m = recv(&mut ws).await;
    assert_eq!(m["t"], "reauthed");
    assert!(m["expires"].as_i64().unwrap() > 0);
    tokio::time::sleep(Duration::from_millis(1600)).await;
    send(&mut ws, json!({"t": "ping"})).await;
    assert_eq!(recv(&mut ws).await["t"], "pong");
    let other = s.pair("b").await;
    send(&mut ws, json!({"t": "reauth", "session": other})).await;
    assert!(closed(&mut ws).await);
}

#[tokio::test]
async fn revoke_drops_a_live_session() {
    let s = start();
    let d = s.pair_dev("a").await;
    let session = s.login(&d).await;
    let mut ws = connect(&s, &session).await;
    let out = s.admin(&["devices", "revoke", &d.id]);
    assert!(out.status.success());
    assert_eq!(s.vault_status(&session).await, 401);
    send(&mut ws, json!({"t": "ping"})).await;
    assert!(closed(&mut ws).await);
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
    assert!(!s.admin(&["devices", "revoke", &d.id]).status.success());
}

// ---------- OIDC ----------

struct Issuer {
    child: Child,
    url: String,
}

impl Drop for Issuer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn issuer() -> Issuer {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let bin = dir.join("target/debug/examples/mock_issuer");
    if !bin.exists() {
        let st = Command::new("cargo")
            .args(["build", "--example", "mock_issuer"])
            .current_dir(dir)
            .status()
            .unwrap();
        assert!(st.success());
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

impl Issuer {
    async fn mint(&self, v: Value) -> String {
        reqwest::Client::new()
            .post(format!("{}/mint", self.url))
            .json(&v)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
    }

    async fn jwks_hits(&self) -> u64 {
        let v: Value = reqwest::get(format!("{}/stats", self.url))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        v["jwks_hits"].as_u64().unwrap()
    }
}

fn oidc_server(iss: &Issuer) -> Server {
    start_with(&[
        ("OBSYNC_OIDC_ISSUER", &iss.url),
        ("OBSYNC_OIDC_CLIENT_ID", "obsync"),
        ("OBSYNC_OIDC_ALLOWED_SUBS", "user-1, user-2"),
        ("OBSYNC_AUTH_DEVICE_KEY", "false"),
    ])
}

const OIDC_DEV: &str = "00112233445566778899aabbccddeeff";

async fn oidc_login(s: &Server, token: &str) -> reqwest::Response {
    s.login_raw(
        json!({"method": "oidc", "access_token": token, "device_id": OIDC_DEV, "name": "phone"}),
    )
    .await
}

#[tokio::test]
async fn oidc_login_checks_the_token() {
    let iss = issuer();
    let s = oidc_server(&iss);
    assert!(s.code.is_none());
    let cfg = reqwest::get(s.http("/auth/config"))
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cfg["methods"], json!(["oidc"]));
    assert_eq!(
        cfg["oidc"],
        json!({"issuer": iss.url, "client_id": "obsync", "scopes": "openid offline_access"})
    );
    let c = reqwest::Client::new();
    let r = c
        .post(s.http("/pair"))
        .json(&json!({"code": "X", "name": "a", "pubkey": "AA=="}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 404);

    let r = oidc_login(&s, &iss.mint(json!({})).await).await;
    assert_eq!(r.status(), 200);
    let session = r.json::<Value>().await.unwrap()["session"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(s.vault_status(&session).await, 200);
    let mut ws = connect(&s, &session).await;
    send(&mut ws, json!({"t": "ping"})).await;
    assert_eq!(recv(&mut ws).await["t"], "pong");
    let out = String::from_utf8(s.admin(&["devices", "list"]).stdout).unwrap();
    assert!(
        out.contains(&format!("oidc:{OIDC_DEV}\tphone")) && out.contains("\toidc"),
        "{out}"
    );
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"sub": "user-2"})).await)
            .await
            .status(),
        200
    );

    let bad = [
        json!({"iss": "http://evil.example"}),
        json!({"aud": "someone-else"}),
        json!({"exp": -120}),
        json!({"nbf": 120}),
        json!({"sub": "intruder"}),
        json!({"alg": "none"}),
        json!({"alg": "HS256"}),
    ];
    for b in bad {
        assert_eq!(
            oidc_login(&s, &iss.mint(b.clone()).await).await.status(),
            401,
            "{b}"
        );
    }
    assert_eq!(oidc_login(&s, "opaque-access-token").await.status(), 401);
    let r = s
        .login_raw(json!({"method": "oidc", "access_token": iss.mint(json!({})).await, "device_id": "short", "name": "x"}))
        .await;
    assert_eq!(r.status(), 401);
    let r = s
        .login_raw(json!({"method": "device_key", "device_id": "x", "nonce": "x", "sig": "x"}))
        .await;
    assert_eq!(r.status(), 401);
}

#[tokio::test]
async fn oidc_unknown_kid_refetches_jwks_once() {
    let iss = issuer();
    let s = oidc_server(&iss);
    assert_eq!(iss.jwks_hits().await, 1);
    reqwest::Client::new()
        .post(format!("{}/rotate", iss.url))
        .send()
        .await
        .unwrap();
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"kid": "k2"})).await)
            .await
            .status(),
        200
    );
    assert_eq!(iss.jwks_hits().await, 2);
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"kid": "k9"})).await)
            .await
            .status(),
        401
    );
    assert_eq!(iss.jwks_hits().await, 2);
}

fn refuses(env: &[(&str, &str)], needle: &str) {
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(BIN)
        .env("OBSYNC_DATA", dir.path())
        .env("OBSYNC_BIND", format!("127.0.0.1:{}", free_port()))
        .envs(env.iter().copied())
        .output()
        .unwrap();
    assert!(!out.status.success());
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(err.contains(needle), "{err}");
}

#[test]
fn start_refuses_unsafe_auth_settings() {
    refuses(
        &[
            ("OBSYNC_OIDC_ISSUER", "http://127.0.0.1:1"),
            ("OBSYNC_OIDC_CLIENT_ID", "obsync"),
        ],
        "OBSYNC_OIDC_ALLOWED_SUBS",
    );
    refuses(
        &[("OBSYNC_AUTH_DEVICE_KEY", "false")],
        "all login methods are off",
    );
}
