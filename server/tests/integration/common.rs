#![allow(dead_code)]
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::BigInt;
use diesel::sqlite::SqliteConnection;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use obsink_protocol::auth::{new_signing_key, pubkey_b64, sign};
use obsink_protocol::routes;
use obsink_protocol::testkit::ServerProc;
use p256::ecdsa::SigningKey;
use serde_json::{Value, json};
use std::ops::Deref;
use std::path::Path;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, Text, Transact, Update};

pub const BIN: &str = env!("CARGO_BIN_EXE_obsink-server");
pub const DOC: &str = "0123456789abcdef0123456789abcdef";

pub struct Server {
    proc: ServerProc,
    pub client: reqwest::Client,
}

impl Deref for Server {
    type Target = ServerProc;

    fn deref(&self) -> &ServerProc {
        &self.proc
    }
}

impl std::ops::DerefMut for Server {
    fn deref_mut(&mut self) -> &mut ServerProc {
        &mut self.proc
    }
}

pub fn start() -> Server {
    start_with(&[])
}

pub fn start_with(env: &[(&str, &str)]) -> Server {
    Server {
        proc: ServerProc::start(Path::new(BIN), env),
        client: reqwest::Client::new(),
    }
}

pub struct Dev {
    pub id: String,
    pub key: SigningKey,
}

impl Server {
    pub fn http(&self, p: &str) -> String {
        format!("{}{}", self.url(), p)
    }

    pub async fn post_json(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .post(self.http(path))
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    pub async fn get_json(&self, path: &str) -> Value {
        self.client
            .get(self.http(path))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    pub async fn pair_dev(&self, name: &str) -> Dev {
        let key = new_signing_key();
        let code = match &self.code {
            Some(c) if name == "a" => c.clone(),
            _ => self.pairing_code(),
        };
        let r = self
            .post_json(
                routes::PAIR,
                json!({"code": code, "name": name, "pubkey": pubkey_b64(&key)}),
            )
            .await;
        assert_eq!(r.status(), 200);
        Dev {
            id: r.json::<Value>().await.unwrap()["device_id"]
                .as_str()
                .unwrap()
                .to_string(),
            key,
        }
    }

    pub async fn challenge(&self, device_id: &str) -> String {
        let r = self
            .post_json(routes::AUTH_CHALLENGE, json!({"device_id": device_id}))
            .await;
        assert_eq!(r.status(), 200);
        r.json::<Value>().await.unwrap()["nonce"]
            .as_str()
            .unwrap()
            .to_string()
    }

    pub async fn login_raw(&self, body: Value) -> reqwest::Response {
        self.post_json(routes::AUTH_LOGIN, body).await
    }

    pub async fn key_login(&self, id: &str, key: &SigningKey, nonce: &str) -> reqwest::Response {
        let sig = sign(key, id, &B64.decode(nonce).unwrap());
        self.login_raw(json!({"method": "device_key", "device_id": id, "nonce": nonce, "sig": sig}))
            .await
    }

    pub async fn login(&self, d: &Dev) -> String {
        let nonce = self.challenge(&d.id).await;
        let r = self.key_login(&d.id, &d.key, &nonce).await;
        assert_eq!(r.status(), 200);
        r.json::<Value>().await.unwrap()["session"]
            .as_str()
            .unwrap()
            .to_string()
    }

    /// Pairs a new device and returns a session for it.
    pub async fn pair(&self, name: &str) -> String {
        let d = self.pair_dev(name).await;
        self.login(&d).await
    }

    pub async fn vault_status(&self, session: &str) -> u16 {
        self.client
            .get(self.http(routes::VAULT))
            .bearer_auth(session)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    }

    /// Opens a WebSocket and sends the auth frame. Does not wait for the answer.
    pub async fn ws_raw(&self, session: &str) -> Ws {
        let (stream, _) =
            tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{}{}", self.port, routes::WS))
                .await
                .unwrap();
        let mut ws = Ws { stream };
        ws.send(json!({"t": "auth", "session": session})).await;
        ws
    }

    /// Opens a WebSocket and waits for `ready`.
    pub async fn ws(&self, session: &str) -> Ws {
        let mut ws = self.ws_raw(session).await;
        let m = ws.recv().await;
        assert_eq!(m["t"], "ready");
        ws
    }

    pub async fn ws_auth_closes(&self, session: &str) -> bool {
        self.ws_raw(session).await.closed().await
    }

    /// Pairs devices a and b, logs both in and opens a WebSocket for each.
    pub async fn two_clients(&self) -> (Dev, Dev, Ws, Ws) {
        let (da, db) = (self.pair_dev("a").await, self.pair_dev("b").await);
        let (ta, tb) = (self.login(&da).await, self.login(&db).await);
        let (a, b) = (self.ws(&ta).await, self.ws(&tb).await);
        (da, db, a, b)
    }

    /// Sends a frame of `bytes` characters of data and reports whether the server closed the socket.
    pub async fn oversize_closes(&self, token: &str, bytes: usize) -> bool {
        let mut ws = self.ws(token).await;
        let over = format!(
            "{{\"t\":\"push\",\"id\":\"x\",\"doc\":\"{DOC}\",\"data\":\"{}\"}}",
            "A".repeat(bytes)
        );
        let _ = ws.stream.send(Message::text(over)).await;
        ws.closed().await
    }
}

pub struct Ws {
    pub stream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
}

impl Ws {
    pub async fn send(&mut self, v: Value) {
        self.stream
            .send(Message::text(v.to_string()))
            .await
            .unwrap();
    }

    pub async fn recv(&mut self) -> Value {
        loop {
            let m = tokio::time::timeout(Duration::from_secs(5), self.stream.next())
                .await
                .expect("timeout")
                .unwrap()
                .unwrap();
            if let Message::Text(t) = m {
                return serde_json::from_str(&t).unwrap();
            }
        }
    }

    /// Sends a frame and returns the next frame.
    pub async fn request(&mut self, v: Value) -> Value {
        self.send(v).await;
        self.recv().await
    }

    pub async fn closed(&mut self) -> bool {
        loop {
            match tokio::time::timeout(Duration::from_secs(5), self.stream.next()).await {
                Err(_) => return false,
                Ok(None | Some(Err(_)) | Some(Ok(Message::Close(_)))) => return true,
                Ok(Some(Ok(_))) => continue,
            }
        }
    }

    pub async fn ping(&mut self) {
        assert_eq!(self.request(json!({"t": "ping"})).await["t"], "pong");
    }

    /// Pulls `doc` after `after`. Returns the frames before `synced`, and the `synced` frame.
    pub async fn pull(&mut self, doc: &str, after: i64) -> (Vec<Value>, Value) {
        self.send(json!({"t": "pull", "doc": doc, "after": after}))
            .await;
        let mut got = vec![];
        loop {
            let m = self.recv().await;
            if m["t"] == "synced" {
                return (got, m);
            }
            got.push(m);
        }
    }

    /// Returns the audit rows and the devices.
    pub async fn audit_pull(&mut self) -> (Vec<Value>, Vec<Value>) {
        let m = self
            .request(json!({"t": "audit_pull", "id": "ap", "after": 0, "limit": 1000}))
            .await;
        assert_eq!(m["t"], "audit");
        (
            m["rows"].as_array().unwrap().clone(),
            m["devices"].as_array().unwrap().clone(),
        )
    }

    pub async fn index_pull(&mut self) -> Value {
        self.request(json!({"t": "index_pull", "after": 0})).await
    }

    pub async fn push_text(&mut self, doc: &Doc, id: &str, at: u32, s: &str) -> Value {
        self.request(push_json(id, DOC, &edit(doc, at, s))).await
    }

    pub async fn versions(&mut self) -> Vec<i64> {
        self.request(json!({"t": "versions", "id": "v", "doc": DOC}))
            .await["list"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["upto"].as_i64().unwrap())
            .collect()
    }
}

pub fn push_json(id: &str, doc: &str, data: &[u8]) -> Value {
    json!({"t": "push", "id": id, "doc": doc, "data": B64.encode(data)})
}

pub fn index_entry(file: &str) -> Value {
    json!({"file": file.repeat(32), "type": "note", "path_key": "1".repeat(64), "meta": "AAEC", "blob": null, "deleted": false})
}

pub fn index_put(id: &str, entry: Value) -> Value {
    json!({"t": "index_put", "id": id, "entry": entry})
}

pub fn edit(doc: &Doc, at: u32, s: &str) -> Vec<u8> {
    let t = doc.get_or_insert_text("t");
    let mut txn = doc.transact_mut();
    t.insert(&mut txn, at, s);
    txn.encode_update_v1()
}

pub fn apply(doc: &Doc, data: &str) {
    let u = Update::decode_v1(&B64.decode(data).unwrap()).unwrap();
    doc.transact_mut().apply_update(u).unwrap();
}

pub fn text(doc: &Doc) -> String {
    let t = doc.get_or_insert_text("t");
    t.get_string(&doc.transact())
}

pub fn full_state(doc: &Doc) -> String {
    B64.encode(
        doc.transact()
            .encode_state_as_update_v1(&yrs::StateVector::default()),
    )
}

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
