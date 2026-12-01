use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

pub fn b64e(d: &[u8]) -> String {
    B64.encode(d)
}

pub fn b64d(s: &str) -> Result<Vec<u8>> {
    Ok(B64.decode(s)?)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub file: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub path_key: String,
    pub meta: String,
    pub blob: Option<String>,
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VersionInfo {
    pub upto: i64,
    pub created: i64,
    pub size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    Auth {
        token: String,
    },
    Pull {
        doc: String,
        after: i64,
    },
    Push {
        id: String,
        doc: String,
        data: String,
    },
    Snapshot {
        id: String,
        doc: String,
        upto: i64,
        data: String,
    },
    Versions {
        id: String,
        doc: String,
    },
    GetSnapshot {
        id: String,
        doc: String,
        upto: i64,
    },
    IndexPull {
        after: i64,
    },
    IndexPut {
        id: String,
        entry: Entry,
    },
    Awareness {
        data: String,
    },
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Ready {
        rev: i64,
    },
    Update {
        doc: String,
        seq: i64,
        data: String,
    },
    Snapshot {
        doc: String,
        upto: i64,
        data: String,
    },
    Synced {
        doc: String,
        seq: i64,
    },
    Ack {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        doc: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rev: Option<i64>,
    },
    Reject {
        id: String,
        reason: String,
        file: String,
    },
    Versions {
        id: String,
        doc: String,
        list: Vec<VersionInfo>,
    },
    SnapshotData {
        id: String,
        doc: String,
        upto: i64,
        data: String,
    },
    Index {
        rev: i64,
        entries: Vec<Entry>,
    },
    IndexEntry {
        entry: Entry,
    },
    Awareness {
        from: String,
        data: String,
    },
    Error {
        id: String,
        message: String,
    },
    Pong,
}

fn msg_id(m: &ServerMsg) -> Option<&str> {
    match m {
        ServerMsg::Ack { id, .. }
        | ServerMsg::Reject { id, .. }
        | ServerMsg::Versions { id, .. }
        | ServerMsg::SnapshotData { id, .. }
        | ServerMsg::Error { id, .. } => (!id.is_empty()).then_some(id.as_str()),
        _ => None,
    }
}

#[derive(Debug, Default)]
pub struct PullResult {
    pub snapshot: Option<(i64, String)>,
    pub updates: Vec<(i64, String)>,
    pub synced_seq: i64,
}

struct Collector {
    res: PullResult,
    done: Option<oneshot::Sender<PullResult>>,
}

pub enum Event {
    Connected(Arc<Conn>, i64),
    Disconnected,
    ConnectFailed(String),
    Server(ServerMsg),
}

type IndexWaiter = oneshot::Sender<(i64, Vec<Entry>)>;

pub struct Conn {
    tx: mpsc::UnboundedSender<String>,
    waiters: Mutex<HashMap<String, oneshot::Sender<ServerMsg>>>,
    pulls: Mutex<HashMap<String, Collector>>,
    index_waiter: Mutex<Option<IndexWaiter>>,
    next_id: AtomicU64,
}

impl Conn {
    fn new(tx: mpsc::UnboundedSender<String>) -> Conn {
        Conn {
            tx,
            waiters: Mutex::new(HashMap::new()),
            pulls: Mutex::new(HashMap::new()),
            index_waiter: Mutex::new(None),
            next_id: AtomicU64::new(1),
        }
    }

    fn send_raw(&self, m: &ClientMsg) -> bool {
        self.tx
            .send(serde_json::to_string(m).expect("serializable"))
            .is_ok()
    }

    fn fail_all(&self) {
        self.waiters.lock().unwrap().clear();
        self.pulls.lock().unwrap().clear();
        *self.index_waiter.lock().unwrap() = None;
    }

    pub async fn request(&self, build: impl FnOnce(String) -> ClientMsg) -> Result<ServerMsg> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = oneshot::channel();
        self.waiters.lock().unwrap().insert(id.clone(), tx);
        if !self.send_raw(&build(id.clone())) {
            self.waiters.lock().unwrap().remove(&id);
            bail!("offline");
        }
        match tokio::time::timeout(Duration::from_secs(60), rx).await {
            Ok(Ok(m)) => Ok(m),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => {
                self.waiters.lock().unwrap().remove(&id);
                bail!("request timed out")
            }
        }
    }

    pub async fn index_pull(&self, after: i64) -> Result<(i64, Vec<Entry>)> {
        let (tx, rx) = oneshot::channel();
        *self.index_waiter.lock().unwrap() = Some(tx);
        if !self.send_raw(&ClientMsg::IndexPull { after }) {
            bail!("offline");
        }
        match tokio::time::timeout(Duration::from_secs(60), rx).await {
            Ok(Ok(r)) => Ok(r),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => bail!("index pull timed out"),
        }
    }

    pub async fn pull(&self, doc: &str, after: i64) -> Result<PullResult> {
        let (tx, rx) = oneshot::channel();
        self.pulls.lock().unwrap().insert(
            doc.to_string(),
            Collector {
                res: PullResult::default(),
                done: Some(tx),
            },
        );
        if !self.send_raw(&ClientMsg::Pull {
            doc: doc.to_string(),
            after,
        }) {
            self.pulls.lock().unwrap().remove(doc);
            bail!("offline");
        }
        match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Ok(Ok(r)) => Ok(r),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => {
                self.pulls.lock().unwrap().remove(doc);
                bail!("pull timed out")
            }
        }
    }

    pub fn is_open(&self) -> bool {
        !self.tx.is_closed()
    }

    /// Returns the message when nobody on the connection side claims it.
    fn route(&self, m: ServerMsg) -> Option<ServerMsg> {
        if let Some(id) = msg_id(&m) {
            if let Some(w) = self.waiters.lock().unwrap().remove(id) {
                let _ = w.send(m);
                return None;
            }
            return Some(m);
        }
        match m {
            ServerMsg::Index { rev, entries } => {
                if let Some(w) = self.index_waiter.lock().unwrap().take() {
                    let _ = w.send((rev, entries));
                    return None;
                }
                Some(ServerMsg::Index { rev, entries })
            }
            ServerMsg::Update { doc, seq, data } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(c) = pulls.get_mut(&doc) {
                    c.res.updates.push((seq, data));
                    return None;
                }
                Some(ServerMsg::Update { doc, seq, data })
            }
            ServerMsg::Snapshot { doc, upto, data } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(c) = pulls.get_mut(&doc) {
                    c.res.snapshot = Some((upto, data));
                    return None;
                }
                Some(ServerMsg::Snapshot { doc, upto, data })
            }
            ServerMsg::Synced { doc, seq } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(mut c) = pulls.remove(&doc) {
                    c.res.synced_seq = seq;
                    if let Some(d) = c.done.take() {
                        let _ = d.send(c.res);
                    }
                    return None;
                }
                Some(ServerMsg::Synced { doc, seq })
            }
            other => Some(other),
        }
    }
}

pub fn ws_url(base: &str) -> String {
    let b = base.trim_end_matches('/');
    let b = if let Some(r) = b.strip_prefix("https://") {
        format!("wss://{r}")
    } else if let Some(r) = b.strip_prefix("http://") {
        format!("ws://{r}")
    } else {
        b.to_string()
    };
    format!("{b}/ws")
}

pub fn backoff(attempt: u32) -> Duration {
    let base = 1000u64.saturating_mul(1u64 << attempt.min(5)).min(30_000);
    let jitter = rand::random::<u64>() % (base / 4 + 1);
    Duration::from_millis(base - base / 8 + jitter)
}

pub const PING_EVERY: Duration = Duration::from_secs(25);
pub const PONG_WITHIN: Duration = Duration::from_secs(10);

/// Keeps one authenticated WebSocket open. Reports what happens as events. Stops when `stop` fires.
pub async fn run_connection(
    base: String,
    token: String,
    events: mpsc::UnboundedSender<Event>,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let url = ws_url(&base);
    let mut attempt: u32 = 0;
    loop {
        if *stop.borrow() {
            return;
        }
        let connect = tokio::select! {
            r = connect_and_auth(&url, &token) => r,
            _ = stop.changed() => return,
        };
        match connect {
            Ok((mut ws, rev)) => {
                attempt = 0;
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
                let conn = Arc::new(Conn::new(out_tx));
                let _ = events.send(Event::Connected(conn.clone(), rev));
                let mut ping =
                    tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
                let mut pong_deadline: Option<tokio::time::Instant> = None;
                let reason = loop {
                    let deadline = async {
                        match pong_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending::<()>().await,
                        }
                    };
                    tokio::select! {
                        _ = stop.changed() => {
                            let _ = ws.close(None).await;
                            conn.fail_all();
                            let _ = events.send(Event::Disconnected);
                            return;
                        }
                        _ = ping.tick() => {
                            if ws.send(Message::text(serde_json::to_string(&ClientMsg::Ping).unwrap())).await.is_err() { break "send failed".to_string(); }
                            pong_deadline.get_or_insert(tokio::time::Instant::now() + PONG_WITHIN);
                        }
                        _ = deadline => break "no pong".to_string(),
                        out = out_rx.recv() => {
                            let Some(text) = out else { break "closed".to_string() };
                            if ws.send(Message::text(text)).await.is_err() { break "send failed".to_string(); }
                        }
                        incoming = ws.next() => {
                            match incoming {
                                Some(Ok(Message::Text(t))) => match serde_json::from_str::<ServerMsg>(&t) {
                                    Ok(ServerMsg::Pong) => pong_deadline = None,
                                    Ok(m) => if let Some(m) = conn.route(m) { let _ = events.send(Event::Server(m)); },
                                    Err(e) => tracing::debug!("bad frame: {e}"),
                                },
                                Some(Ok(Message::Close(_))) | None => break "closed by server".to_string(),
                                Some(Ok(_)) => {}
                                Some(Err(e)) => break e.to_string(),
                            }
                        }
                    }
                };
                tracing::info!("connection lost: {reason}");
                conn.fail_all();
                drop(out_rx);
                let _ = events.send(Event::Disconnected);
            }
            Err(e) => {
                let _ = events.send(Event::ConnectFailed(e.to_string()));
                attempt += 1;
            }
        }
        let wait = backoff(attempt);
        tracing::debug!(?wait, "reconnecting");
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stop.changed() => return,
        }
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_and_auth(url: &str, token: &str) -> Result<(Ws, i64)> {
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(url),
    )
    .await
    .map_err(|_| anyhow!("connect timed out"))??;
    ws.send(Message::text(serde_json::to_string(&ClientMsg::Auth {
        token: token.to_string(),
    })?))
    .await?;
    let first = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(m) = ws.next().await {
            if let Message::Text(t) = m? {
                return Ok::<_, anyhow::Error>(serde_json::from_str::<ServerMsg>(&t)?);
            }
        }
        bail!("closed before ready (bad token?)")
    })
    .await
    .map_err(|_| anyhow!("no ready from server"))??;
    match first {
        ServerMsg::Ready { rev } => Ok((ws, rev)),
        other => bail!("unexpected first frame: {other:?}"),
    }
}

// ---------- HTTP ----------

#[derive(Debug, Deserialize)]
pub struct VaultInfo {
    pub initialized: bool,
    pub salt: Option<String>,
    pub kdf: Option<crate::crypto::KdfParams>,
    pub key_check: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PairResult {
    pub device_id: String,
    pub token: String,
}

#[derive(Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
    token: Option<String>,
}

impl Api {
    pub fn new(base: &str, token: Option<&str>) -> Api {
        let http = reqwest::Client::builder()
            .user_agent("obsync")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("http client");
        Api {
            http,
            base: base.trim_end_matches('/').to_string(),
            token: token.map(String::from),
        }
    }

    fn req(&self, m: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        let r = self.http.request(m, format!("{}{}", self.base, path));
        match &self.token {
            Some(t) => r.bearer_auth(t),
            None => r,
        }
    }

    pub async fn pair(&self, code: &str, name: &str) -> Result<PairResult> {
        let r = self
            .req(reqwest::Method::POST, "/pair")
            .json(&serde_json::json!({"code": code, "name": name}))
            .send()
            .await?;
        if r.status() != 200 {
            bail!("pairing failed ({})", r.status());
        }
        Ok(r.json().await?)
    }

    pub async fn get_vault(&self) -> Result<VaultInfo> {
        let r = self.req(reqwest::Method::GET, "/vault").send().await?;
        if r.status() != 200 {
            bail!("vault request failed ({})", r.status());
        }
        Ok(r.json().await?)
    }

    pub async fn put_vault(
        &self,
        salt: &str,
        kdf: crate::crypto::KdfParams,
        key_check: &str,
    ) -> Result<bool> {
        let r = self
            .req(reqwest::Method::PUT, "/vault")
            .json(&serde_json::json!({"salt": salt, "kdf": kdf, "key_check": key_check}))
            .send()
            .await?;
        match r.status().as_u16() {
            204 => Ok(true),
            409 => Ok(false),
            s => bail!("vault init failed ({s})"),
        }
    }

    pub async fn blob_exists(&self, hash: &str) -> Result<bool> {
        Ok(self
            .req(reqwest::Method::HEAD, &format!("/blob/{hash}"))
            .send()
            .await?
            .status()
            == 200)
    }

    pub async fn put_blob(&self, hash: &str, data: bytes::Bytes) -> Result<()> {
        if self.blob_exists(hash).await? {
            return Ok(());
        }
        let r = self
            .req(reqwest::Method::PUT, &format!("/blob/{hash}"))
            .body(data)
            .send()
            .await?;
        if r.status() != 204 {
            bail!("blob upload failed ({})", r.status());
        }
        Ok(())
    }

    /// Downloads into one buffer. Waits for memory budget (in KiB) before it reads the body.
    pub async fn get_blob_budgeted(
        &self,
        hash: &str,
        budget: &Arc<tokio::sync::Semaphore>,
        max_kb: usize,
    ) -> Result<(Vec<u8>, tokio::sync::OwnedSemaphorePermit)> {
        let mut r = self
            .req(reqwest::Method::GET, &format!("/blob/{hash}"))
            .send()
            .await?;
        if r.status() != 200 {
            bail!("blob download failed ({})", r.status());
        }
        let len = r.content_length().unwrap_or(0) as usize;
        let kb = (len / 1024 + 1).min(max_kb) as u32;
        let permit = budget.clone().acquire_many_owned(kb).await?;
        let mut out = Vec::with_capacity(len);
        while let Some(chunk) = r.chunk().await? {
            out.extend_from_slice(&chunk);
        }
        Ok((out, permit))
    }

    pub async fn get_blob(&self, hash: &str) -> Result<Vec<u8>> {
        let mut r = self
            .req(reqwest::Method::GET, &format!("/blob/{hash}"))
            .send()
            .await?;
        if r.status() != 200 {
            bail!("blob download failed ({})", r.status());
        }
        let mut out =
            Vec::with_capacity(r.content_length().unwrap_or(0) as usize + crate::crypto::OVERHEAD);
        while let Some(chunk) = r.chunk().await? {
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors() -> Value {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/vectors/frames.json"
        );
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn client_frames_roundtrip() {
        for v in vectors()["client"].as_array().unwrap() {
            let m: ClientMsg = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&m).unwrap(), v);
        }
    }

    #[test]
    fn server_frames_roundtrip() {
        for v in vectors()["server"].as_array().unwrap() {
            let m: ServerMsg = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(&serde_json::to_value(&m).unwrap(), v);
        }
    }

    #[test]
    fn urls_and_backoff() {
        assert_eq!(ws_url("http://h:1/"), "ws://h:1/ws");
        assert_eq!(ws_url("https://h"), "wss://h/ws");
        for a in 0..10 {
            let d = backoff(a);
            assert!(
                d >= Duration::from_millis(800) && d <= Duration::from_millis(37_500),
                "{d:?}"
            );
        }
        assert!(backoff(0) < Duration::from_millis(1600));
    }

    #[tokio::test]
    async fn pull_collects_and_routes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let conn = Arc::new(Conn::new(tx));
        let c2 = conn.clone();
        let h = tokio::spawn(async move { c2.pull("d1", 0).await.unwrap() });
        let sent = rx.recv().await.unwrap();
        assert!(sent.contains("\"pull\""));
        assert!(
            conn.route(ServerMsg::Snapshot {
                doc: "d1".into(),
                upto: 3,
                data: "s".into()
            })
            .is_none()
        );
        assert!(
            conn.route(ServerMsg::Update {
                doc: "d1".into(),
                seq: 4,
                data: "u".into()
            })
            .is_none()
        );
        assert!(
            conn.route(ServerMsg::Update {
                doc: "other".into(),
                seq: 1,
                data: "u".into()
            })
            .is_some()
        );
        assert!(
            conn.route(ServerMsg::Synced {
                doc: "d1".into(),
                seq: 4
            })
            .is_none()
        );
        let r = h.await.unwrap();
        assert_eq!(r.snapshot, Some((3, "s".into())));
        assert_eq!(r.updates, vec![(4, "u".into())]);
        assert_eq!(r.synced_seq, 4);
    }
}
