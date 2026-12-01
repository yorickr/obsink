use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, Text, Transact, Update};

struct Server {
    child: Child,
    port: u16,
    code: String,
    _dir: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn start() -> Server {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let mut child = Command::new(env!("CARGO_BIN_EXE_obsync-server"))
        .env("OBSYNC_DATA", dir.path())
        .env("OBSYNC_BIND", format!("127.0.0.1:{port}"))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let code = lines.next().unwrap().unwrap().rsplit(": ").next().unwrap().to_string();
    let l = lines.next().unwrap().unwrap();
    assert!(l.starts_with("listening"));
    std::mem::forget(lines);
    Server { child, port, code, _dir: dir }
}

impl Server {
    fn http(&self, p: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, p)
    }

    async fn pair(&self, name: &str) -> String {
        let r = reqwest::Client::new()
            .post(self.http("/pair"))
            .json(&json!({"code": self.code, "name": name}))
            .send()
            .await
            .unwrap();
        if !r.status().is_success() {
            let code = String::from_utf8(
                Command::new(env!("CARGO_BIN_EXE_obsync-server"))
                    .env("OBSYNC_DATA", self._dir.path())
                    .arg("pairing-code")
                    .output()
                    .unwrap()
                    .stdout,
            )
            .unwrap();
            let r = reqwest::Client::new()
                .post(self.http("/pair"))
                .json(&json!({"code": code.trim(), "name": name}))
                .send()
                .await
                .unwrap();
            return r.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string();
        }
        r.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string()
    }
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(s: &Server, token: &str) -> Ws {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/ws", s.port)).await.unwrap();
    ws.send(Message::text(json!({"t": "auth", "token": token}).to_string())).await.unwrap();
    let m = recv(&mut ws).await;
    assert_eq!(m["t"], "ready");
    ws
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("timeout").unwrap().unwrap();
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
    send(&mut a, json!({"t": "push", "id": "1", "doc": DOC, "data": B64.encode(&u)})).await;
    assert_eq!(recv(&mut a).await["t"], "ack");
    let m = recv(&mut b).await;
    assert_eq!(m["t"], "update");
    apply(&db, m["data"].as_str().unwrap());
    assert_eq!(text(&db), "hello");

    let ua = edit(&da, 0, "A:");
    let ub = edit(&db, 5, ":B");
    send(&mut a, json!({"t": "push", "id": "2", "doc": DOC, "data": B64.encode(&ua)})).await;
    send(&mut b, json!({"t": "push", "id": "3", "doc": DOC, "data": B64.encode(&ub)})).await;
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
    send(&mut a, json!({"t": "push", "id": "1", "doc": DOC, "data": B64.encode(edit(&da, 0, "one"))})).await;
    recv(&mut a).await;
    let m = recv(&mut b).await;
    apply(&db, m["data"].as_str().unwrap());
    let cursor = m["seq"].as_i64().unwrap();
    drop(b);

    send(&mut a, json!({"t": "push", "id": "2", "doc": DOC, "data": B64.encode(edit(&da, 3, " two"))})).await;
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
    send(&mut b, json!({"t": "push", "id": "3", "doc": DOC, "data": B64.encode(&offline)})).await;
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
    let full = da.transact().encode_state_as_update_v1(&yrs::StateVector::default());
    send(&mut a, json!({"t": "snapshot", "id": "s", "doc": DOC, "upto": 3, "data": B64.encode(&full)})).await;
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
    assert_eq!(c.put(&url).body(body.clone()).send().await.unwrap().status(), 401);
    let bad = s.http(&format!("/blob/{}", "0".repeat(64)));
    assert_eq!(c.put(&bad).bearer_auth(&token).body(body.clone()).send().await.unwrap().status(), 400);
    assert_eq!(c.put(&url).bearer_auth(&token).body(body.clone()).send().await.unwrap().status(), 204);
    assert_eq!(c.head(&url).bearer_auth(&token).send().await.unwrap().status(), 200);
    assert_eq!(c.get(&url).bearer_auth(&token).send().await.unwrap().bytes().await.unwrap().to_vec(), body);
    assert_eq!(c.get(&bad).bearer_auth(&token).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn index_conflict_and_broadcast() {
    let s = start();
    let (ta, tb) = (s.pair("a").await, s.pair("b").await);
    let (mut a, mut b) = (connect(&s, &ta).await, connect(&s, &tb).await);
    let entry = |file: &str, key: &str| {
        json!({"file": file.repeat(32), "type": "note", "path_key": key.repeat(64), "meta": "AAEC", "blob": null, "deleted": false})
    };
    send(&mut a, json!({"t": "index_put", "id": "1", "entry": entry("a", "1")})).await;
    assert_eq!(recv(&mut a).await["rev"], 1);
    assert_eq!(recv(&mut b).await["entry"]["rev"], 1);
    send(&mut b, json!({"t": "index_put", "id": "2", "entry": entry("b", "1")})).await;
    let r = recv(&mut b).await;
    assert_eq!(r["t"], "reject");
    assert_eq!(r["reason"], "path_conflict");
    send(&mut b, json!({"t": "index_pull", "after": 0})).await;
    let m = recv(&mut b).await;
    assert_eq!(m["entries"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn bad_token_is_closed() {
    let s = start();
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}/ws", s.port)).await.unwrap();
    ws.send(Message::text(json!({"t": "auth", "token": "nope"}).to_string())).await.unwrap();
    let m = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.unwrap();
    assert!(matches!(m, None | Some(Ok(Message::Close(_))) | Some(Err(_))));
}
