use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use obsink_protocol::auth::{new_signing_key, pubkey_b64, sign};
use obsink_protocol::routes;
use obsink_protocol::testkit::{Issuer, free_port, issuer, spawn_server};
use p256::ecdsa::SigningKey;
use serde_json::{Value, json};
use std::path::Path;
use std::process::{Child, Command};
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

const BIN: &str = env!("CARGO_BIN_EXE_obsink-server");

fn start() -> Server {
    start_with(&[])
}

fn start_with(env: &[(&str, &str)]) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let (child, port, code) = spawn_server(Path::new(BIN), dir.path(), env);
    Server {
        child,
        port,
        code,
        dir,
    }
}

struct Dev {
    id: String,
    key: SigningKey,
}

impl Server {
    fn http(&self, p: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, p)
    }

    fn admin(&self, args: &[&str]) -> std::process::Output {
        Command::new(BIN)
            .env("OBSINK_DATA", self.dir.path())
            .args(args)
            .output()
            .unwrap()
    }

    async fn pair_dev(&self, name: &str) -> Dev {
        let key = new_signing_key();
        let code = match &self.code {
            Some(c) if name == "a" => c.clone(),
            _ => String::from_utf8(self.admin(&["pairing-code"]).stdout)
                .unwrap()
                .trim()
                .to_string(),
        };
        let r = reqwest::Client::new()
            .post(self.http(routes::PAIR))
            .json(&json!({"code": code, "name": name, "pubkey": pubkey_b64(&key)}))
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
            .post(self.http(routes::AUTH_CHALLENGE))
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
            .post(self.http(routes::AUTH_LOGIN))
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn key_login(&self, id: &str, key: &SigningKey, nonce: &str) -> reqwest::Response {
        let sig = sign(key, id, &B64.decode(nonce).unwrap());
        self.login_raw(json!({"method": "device_key", "device_id": id, "nonce": nonce, "sig": sig}))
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
            .get(self.http(routes::VAULT))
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

/// Opens a WebSocket and sends the auth frame. Does not wait for the answer.
async fn ws_auth(s: &Server, session: &str) -> Ws {
    let (mut ws, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}{}", s.port, routes::WS))
            .await
            .unwrap();
    ws.send(Message::text(
        json!({"t": "auth", "session": session}).to_string(),
    ))
    .await
    .unwrap();
    ws
}

async fn connect(s: &Server, session: &str) -> Ws {
    let mut ws = ws_auth(s, session).await;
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
    let url = s.http(&routes::blob(&hash));
    assert_eq!(
        c.put(&url)
            .body(body.clone())
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let bad = s.http(&routes::blob(&"0".repeat(64)));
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
    closed(&mut ws_auth(s, session).await).await
}

#[tokio::test]
async fn bad_session_is_closed() {
    let s = start();
    assert!(ws_auth_closes(&s, "nope").await);
}

#[tokio::test]
async fn device_key_session_works_on_http_and_ws() {
    let s = start();
    let r = reqwest::get(s.http(routes::AUTH_CONFIG))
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
        .post(s.http(routes::PAIR))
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
    let key = new_signing_key();
    let nonce = s.challenge("ffffffffffffffff").await;
    assert_eq!(B64.decode(&nonce).unwrap().len(), 32);
    assert_eq!(
        s.key_login("ffffffffffffffff", &key, &nonce).await.status(),
        401
    );
}

#[tokio::test]
async fn expired_session_gives_401_and_closes_ws() {
    let s = start_with(&[("OBSINK_SESSION_TTL_SECS", "2")]);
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
    let s = start_with(&[("OBSINK_SESSION_TTL_SECS", "2")]);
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

fn mock_issuer() -> Issuer {
    issuer(Path::new(env!("CARGO_MANIFEST_DIR")))
}

trait Mock {
    async fn mint(&self, v: Value) -> String;
    async fn jwks_hits(&self) -> u64;
}

impl Mock for Issuer {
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
        ("OBSINK_OIDC_ISSUER", &iss.url),
        ("OBSINK_OIDC_CLIENT_ID", "obsink"),
        ("OBSINK_OIDC_ALLOWED_SUBS", "user-1, user-2"),
        ("OBSINK_AUTH_DEVICE_KEY", "false"),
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
    let iss = mock_issuer();
    let s = oidc_server(&iss);
    assert!(s.code.is_none());
    let cfg = reqwest::get(s.http(routes::AUTH_CONFIG))
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cfg["methods"], json!(["oidc"]));
    assert_eq!(
        cfg["oidc"],
        json!({"issuer": iss.url, "client_id": "obsink", "scopes": "openid offline_access"})
    );
    let c = reqwest::Client::new();
    let r = c
        .post(s.http(routes::PAIR))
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
    let iss = mock_issuer();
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
        .env("OBSINK_DATA", dir.path())
        .env("OBSINK_BIND", format!("127.0.0.1:{}", free_port()))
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
            ("OBSINK_OIDC_ISSUER", "http://127.0.0.1:1"),
            ("OBSINK_OIDC_CLIENT_ID", "obsink"),
        ],
        "OBSINK_OIDC_ALLOWED_SUBS",
    );
    refuses(
        &[("OBSINK_AUTH_DEVICE_KEY", "false")],
        "all login methods are off",
    );
}

async fn push_text(ws: &mut Ws, doc: &Doc, id: &str, at: u32, s: &str) -> Value {
    send(
        ws,
        json!({"t": "push", "id": id, "doc": DOC, "data": B64.encode(edit(doc, at, s))}),
    )
    .await;
    recv(ws).await
}

#[tokio::test]
async fn orphan_doc_update_is_accepted_without_an_index_entry() {
    let s = start();
    let mut a = connect(&s, &s.pair("a").await).await;
    let da = Doc::new();
    let r = push_text(&mut a, &da, "1", 0, "orphan").await;
    assert_eq!(r["t"], "ack");
    assert_eq!(r["seq"], 1);
    send(&mut a, json!({"t": "index_pull", "after": 0})).await;
    let idx = recv(&mut a).await;
    assert_eq!(idx["entries"].as_array().unwrap().len(), 0);

    let mut b = connect(&s, &s.pair("b").await).await;
    send(&mut b, json!({"t": "pull", "doc": DOC, "after": 0})).await;
    let db = Doc::new();
    loop {
        let m = recv(&mut b).await;
        match m["t"].as_str().unwrap() {
            "update" => apply(&db, m["data"].as_str().unwrap()),
            "synced" => {
                assert_eq!(m["seq"], 1);
                break;
            }
            t => panic!("unexpected {t}"),
        }
    }
    assert_eq!(text(&db), "orphan");
}

async fn full_state(doc: &Doc) -> String {
    B64.encode(
        doc.transact()
            .encode_state_as_update_v1(&yrs::StateVector::default()),
    )
}

async fn versions(ws: &mut Ws) -> Vec<i64> {
    send(ws, json!({"t": "versions", "id": "v", "doc": DOC})).await;
    recv(ws).await["list"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["upto"].as_i64().unwrap())
        .collect()
}

#[tokio::test]
async fn compaction_with_a_lower_upto_is_ignored() {
    let s = start();
    let mut a = connect(&s, &s.pair("a").await).await;
    let da = Doc::new();
    for i in 0..5 {
        let at = text(&da).len() as u32;
        push_text(&mut a, &da, "p", at, &i.to_string()).await;
    }
    let full = full_state(&da).await;
    send(
        &mut a,
        json!({"t": "snapshot", "id": "s1", "doc": DOC, "upto": 4, "data": full}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    send(
        &mut a,
        json!({"t": "snapshot", "id": "s2", "doc": DOC, "upto": 3, "data": "AAAA"}),
    )
    .await;
    let r = recv(&mut a).await;
    assert_eq!(r["t"], "ack");
    assert_eq!(versions(&mut a).await, vec![4]);
    send(
        &mut a,
        json!({"t": "snapshot", "id": "s3", "doc": DOC, "upto": 4, "data": "AAAA"}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    assert_eq!(versions(&mut a).await, vec![4]);
    send(
        &mut a,
        json!({"t": "snapshot", "id": "s4", "doc": DOC, "upto": 9, "data": "AAAA"}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "error");
    send(
        &mut a,
        json!({"t": "get_snapshot", "id": "g", "doc": DOC, "upto": 4}),
    )
    .await;
    let g = recv(&mut a).await;
    let db = Doc::new();
    apply(&db, g["data"].as_str().unwrap());
    assert_eq!(text(&db), "01234");
}

#[tokio::test]
async fn two_devices_compacting_at_once_leave_one_consistent_history() {
    let s = start();
    let (ta, tb) = (s.pair("a").await, s.pair("b").await);
    let (mut a, mut b) = (connect(&s, &ta).await, connect(&s, &tb).await);
    let da = Doc::new();
    for i in 0..5 {
        let at = text(&da).len() as u32;
        push_text(&mut a, &da, "p", at, &i.to_string()).await;
    }
    let full = full_state(&da).await;
    for _ in 0..5 {
        recv(&mut b).await;
    }
    send(
        &mut a,
        json!({"t": "snapshot", "id": "sa", "doc": DOC, "upto": 5, "data": full}),
    )
    .await;
    send(
        &mut b,
        json!({"t": "snapshot", "id": "sb", "doc": DOC, "upto": 3, "data": full}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    assert_eq!(recv(&mut b).await["t"], "ack");
    let v = versions(&mut a).await;
    assert!(v == vec![5] || v == vec![3, 5], "{v:?}");

    let mut c = connect(&s, &s.pair("c").await).await;
    send(&mut c, json!({"t": "pull", "doc": DOC, "after": 0})).await;
    let dc = Doc::new();
    loop {
        let m = recv(&mut c).await;
        match m["t"].as_str().unwrap() {
            "snapshot" | "update" => apply(&dc, m["data"].as_str().unwrap()),
            "synced" => {
                assert_eq!(m["seq"], 5);
                break;
            }
            t => panic!("unexpected {t}"),
        }
    }
    assert_eq!(text(&dc), "01234");
}

async fn oversize_closes(s: &Server, token: &str, bytes: usize) -> bool {
    let mut ws = connect(s, token).await;
    let over = format!(
        "{{\"t\":\"push\",\"id\":\"x\",\"doc\":\"{DOC}\",\"data\":\"{}\"}}",
        "A".repeat(bytes)
    );
    let _ = ws.send(Message::text(over)).await;
    closed(&mut ws).await
}

#[tokio::test]
async fn a_frame_under_the_limit_works_and_one_over_it_closes_the_socket() {
    let s = start();
    let token = s.pair("a").await;
    let mut ws = connect(&s, &token).await;
    let big = vec![b'x'; 10 * 1024 * 1024];
    send(
        &mut ws,
        json!({"t": "push", "id": "big", "doc": DOC, "data": B64.encode(&big)}),
    )
    .await;
    let r = recv(&mut ws).await;
    assert_eq!(r["t"], "ack");
    assert_eq!(r["seq"], 1);
    assert!(oversize_closes(&s, &token, 64 * 1024 * 1024 + 1).await);
    let mut again = connect(&s, &token).await;
    send(&mut again, json!({"t": "ping"})).await;
    assert_eq!(recv(&mut again).await["t"], "pong");
}

#[tokio::test]
async fn a_single_frame_of_53_mb_is_accepted_below_the_64_mb_message_limit() {
    let s = start();
    let token = s.pair("a").await;
    let mut ws = connect(&s, &token).await;
    let paste = vec![b'x'; 40 * 1024 * 1024];
    let _ = ws
        .send(Message::text(
            json!({"t": "push", "id": "paste", "doc": DOC, "data": B64.encode(&paste)}).to_string(),
        ))
        .await;
    let r = tokio::time::timeout(Duration::from_secs(10), ws.next()).await;
    let ok = matches!(r, Ok(Some(Ok(Message::Text(ref t)))) if t.contains("\"ack\""));
    assert!(ok, "{r:?}");
}

#[tokio::test]
async fn a_client_that_never_reads_is_closed_when_it_lags() {
    let s = start();
    let (ta, tb) = (s.pair("a").await, s.pair("b").await);
    let mut a = connect(&s, &ta).await;
    let mut slow = connect(&s, &tb).await;
    let da = Doc::new();
    let chunk = "y".repeat(8 * 1024);
    let total = 1500;
    for i in 0..total {
        let at = text(&da).len() as u32;
        let r = push_text(&mut a, &da, &i.to_string(), at, &chunk).await;
        assert_eq!(r["t"], "ack");
    }
    let mut got = 0;
    let closed_early = loop {
        match tokio::time::timeout(Duration::from_secs(3), slow.next()).await {
            Err(_) => break false,
            Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => break true,
            Ok(Some(Ok(Message::Text(_)))) => got += 1,
            Ok(Some(Ok(_))) => {}
        }
    };
    assert!(
        closed_early && got < total,
        "received {got} of {total} frames"
    );
}

// ---------- audit log ----------

async fn audit_pull(ws: &mut Ws) -> (Vec<Value>, Vec<Value>) {
    send(
        ws,
        json!({"t": "audit_pull", "id": "ap", "after": 0, "limit": 1000}),
    )
    .await;
    let m = recv(ws).await;
    assert_eq!(m["t"], "audit");
    (
        m["rows"].as_array().unwrap().clone(),
        m["devices"].as_array().unwrap().clone(),
    )
}

fn kinds<'a>(rows: &'a [Value], kind: &str) -> Vec<&'a Value> {
    rows.iter().filter(|r| r["kind"] == kind).collect()
}

#[tokio::test]
async fn audit_stamps_the_device_on_server_events() {
    let s = start();
    let (da, db) = (s.pair_dev("a").await, s.pair_dev("b").await);
    let (ta, tb) = (s.login(&da).await, s.login(&db).await);
    let (mut a, mut b) = (connect(&s, &ta).await, connect(&s, &tb).await);
    send(
        &mut a,
        json!({"t": "push", "id": "1", "doc": DOC, "data": B64.encode(b"abc")}),
    )
    .await;
    assert_eq!(recv(&mut a).await["seq"], 1);
    let entry = |file: &str| json!({"file": file.repeat(32), "type": "note", "path_key": "1".repeat(64), "meta": "AAEC", "blob": null, "deleted": false});
    send(
        &mut a,
        json!({"t": "index_put", "id": "2", "entry": entry("a")}),
    )
    .await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    send(
        &mut b,
        json!({"t": "index_put", "id": "3", "entry": entry("b")}),
    )
    .await;
    loop {
        let m = recv(&mut b).await;
        if m["t"] == "reject" {
            break;
        }
    }
    let (rows, devices) = audit_pull(&mut b).await;
    let push = kinds(&rows, "push");
    assert_eq!(push.len(), 1);
    assert_eq!(push[0]["device"], da.id.as_str());
    assert_eq!(push[0]["doc"], DOC);
    assert_eq!(push[0]["seq"], 1);
    assert_eq!(push[0]["size"], 3);
    assert!(push[0]["time"].as_i64().unwrap() > 1_600_000_000);
    assert_eq!(kinds(&rows, "index_put")[0]["device"], da.id.as_str());
    let conflict = kinds(&rows, "path_conflict");
    assert_eq!(conflict[0]["device"], db.id.as_str());
    assert_eq!(conflict[0]["doc"], "b".repeat(32));
    let connects: Vec<_> = kinds(&rows, "connect")
        .iter()
        .map(|r| r["device"].clone())
        .collect();
    assert!(connects.contains(&json!(da.id)) && connects.contains(&json!(db.id)));
    assert_eq!(kinds(&rows, "auth_ok").len(), 2);
    assert_eq!(kinds(&rows, "pair").len(), 2);
    assert!(
        devices
            .iter()
            .any(|d| d["id"] == da.id.as_str() && d["name"] == "a")
    );
}

#[tokio::test]
async fn audit_put_checks_kind_and_size_and_stamps_device_and_time() {
    let s = start();
    let d = s.pair_dev("a").await;
    let mut ws = connect(&s, &s.login(&d).await).await;
    let put = |kind: &str, bytes: &[u8]| json!({"t": "audit_put", "id": "p", "kind": kind, "payload": B64.encode(bytes)});
    send(&mut ws, put("push", b"x")).await;
    assert_eq!(recv(&mut ws).await["t"], "error");
    send(&mut ws, put("nonsense", b"x")).await;
    assert_eq!(recv(&mut ws).await["t"], "error");
    send(&mut ws, put("conflict", &vec![0u8; 4097])).await;
    assert_eq!(recv(&mut ws).await["t"], "error");
    send(
        &mut ws,
        json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": "!!"}),
    )
    .await;
    assert_eq!(recv(&mut ws).await["t"], "error");
    send(&mut ws, json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": B64.encode(b"sealed"), "device": "evil", "time": 5})).await;
    assert_eq!(recv(&mut ws).await["t"], "ack");
    send(&mut ws, put("error", &vec![1u8; 4096])).await;
    assert_eq!(recv(&mut ws).await["t"], "ack");
    let (rows, _) = audit_pull(&mut ws).await;
    let c = kinds(&rows, "conflict");
    assert_eq!(c.len(), 1);
    assert_eq!(c[0]["device"], d.id.as_str());
    assert!(c[0]["time"].as_i64().unwrap() > 1_600_000_000);
    assert_eq!(c[0]["payload"], B64.encode(b"sealed"));
    assert_eq!(kinds(&rows, "error").len(), 1);
    assert!(kinds(&rows, "push").is_empty());
}

#[tokio::test]
async fn audit_keeps_only_the_newest_rows() {
    let s = start_with(&[("OBSINK_AUDIT_MAX_ROWS", "5")]);
    let d = s.pair_dev("a").await;
    let mut ws = connect(&s, &s.login(&d).await).await;
    for i in 0..10u8 {
        send(
            &mut ws,
            json!({"t": "audit_put", "id": "p", "kind": "error", "payload": B64.encode([i])}),
        )
        .await;
        assert_eq!(recv(&mut ws).await["t"], "ack");
    }
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(rows.len(), 5);
    let last: Vec<&str> = rows
        .iter()
        .rev()
        .take(3)
        .map(|r| r["payload"].as_str().unwrap())
        .collect();
    assert_eq!(
        last,
        vec![B64.encode([9u8]), B64.encode([8u8]), B64.encode([7u8])]
    );
}

#[tokio::test]
async fn devices_cannot_delete_audit_rows() {
    let s = start();
    let d = s.pair_dev("a").await;
    let mut ws = connect(&s, &s.login(&d).await).await;
    let (before, _) = audit_pull(&mut ws).await;
    for m in [
        json!({"t": "audit_delete", "id": "x", "before": 99999999999i64}),
        json!({"t": "audit_clear", "id": "x"}),
    ] {
        send(&mut ws, m).await;
        assert_eq!(recv(&mut ws).await["t"], "error");
    }
    let (after, _) = audit_pull(&mut ws).await;
    assert!(after.len() >= before.len());
}

#[tokio::test]
async fn audit_records_failed_logins_revoke_and_the_admin_listing_hides_payloads() {
    let s = start();
    let d = s.pair_dev("a").await;
    let other = s.pair_dev("b").await;
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 200);
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &other.key, &nonce).await.status(), 401);
    let mut ws = connect(&s, &s.login(&other).await).await;
    send(&mut ws, json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": B64.encode(b"secret-path.md")})).await;
    assert_eq!(recv(&mut ws).await["t"], "ack");
    assert!(s.admin(&["devices", "revoke", &d.id]).status.success());
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(kinds(&rows, "nonce_reuse")[0]["device"], d.id.as_str());
    assert_eq!(kinds(&rows, "auth_fail")[0]["device"], d.id.as_str());
    assert_eq!(kinds(&rows, "revoke")[0]["device"], d.id.as_str());
    let out = String::from_utf8(s.admin(&["audit"]).stdout).unwrap();
    assert!(out.contains("\tconflict\t"), "{out}");
    assert!(out.contains("<encrypted>"), "{out}");
    assert!(!out.contains("secret-path"), "{out}");
    let none = String::from_utf8(s.admin(&["audit", "--since", "0s"]).stdout).unwrap();
    assert!(none.lines().count() <= out.lines().count());
    assert!(!s.admin(&["audit", "--since", "bogus"]).status.success());
}

#[tokio::test]
async fn audit_records_an_oversize_frame() {
    let s = start();
    let d = s.pair_dev("a").await;
    let token = s.login(&d).await;
    assert!(oversize_closes(&s, &token, 64 * 1024 * 1024 + 1).await);
    let mut ws = connect(&s, &token).await;
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(kinds(&rows, "oversize")[0]["device"], d.id.as_str());
}
