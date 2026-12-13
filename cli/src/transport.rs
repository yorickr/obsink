use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use obsink_protocol::frames::{ClientMsg, Entry, ServerMsg};
use obsink_protocol::http::{AuthConfig, KdfParams, PairReq, PairResp, VaultInfo, VaultInit};
use obsink_protocol::routes;
use obsink_protocol::timers::{DEAD_AFTER, PING_EVERY, RECONNECT_BASE, RECONNECT_CAP};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

/// The default of `OBSINK_MAX_FRAME_MIB` on the server.
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

pub fn b64e(raw_bytes: &[u8]) -> String {
    B64.encode(raw_bytes)
}

pub fn b64d(encoded_text: &str) -> Result<Vec<u8>> {
    Ok(B64.decode(encoded_text)?)
}

fn msg_id(message: &ServerMsg) -> Option<&str> {
    match message {
        ServerMsg::Ack { id, .. }
        | ServerMsg::Reject { id, .. }
        | ServerMsg::Versions { id, .. }
        | ServerMsg::SnapshotData { id, .. }
        | ServerMsg::BlobVersions { id, .. }
        | ServerMsg::Audit { id, .. }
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
    Connected(Arc<Conn>, i64, String),
    Disconnected,
    ConnectFailed(String),
    Server(ServerMsg),
}

type IndexWaiter = oneshot::Sender<(i64, Vec<Entry>)>;

pub struct Conn {
    outbound: mpsc::UnboundedSender<String>,
    waiters: Mutex<HashMap<String, oneshot::Sender<ServerMsg>>>,
    pulls: Mutex<HashMap<String, Collector>>,
    index_waiter: Mutex<Option<IndexWaiter>>,
    next_id: AtomicU64,
}

impl Conn {
    fn new(sender: mpsc::UnboundedSender<String>) -> Conn {
        Conn {
            outbound: sender,
            waiters: Mutex::new(HashMap::new()),
            pulls: Mutex::new(HashMap::new()),
            index_waiter: Mutex::new(None),
            next_id: AtomicU64::new(1),
        }
    }

    fn send_raw(&self, message: &ClientMsg) -> bool {
        self.outbound
            .send(serde_json::to_string(message).expect("serializable"))
            .is_ok()
    }

    fn fail_all(&self) {
        self.waiters.lock().unwrap().clear();
        self.pulls.lock().unwrap().clear();
        *self.index_waiter.lock().unwrap() = None;
    }

    pub async fn request(&self, build: impl FnOnce(String) -> ClientMsg) -> Result<ServerMsg> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (sender, receiver) = oneshot::channel();
        self.waiters.lock().unwrap().insert(id.clone(), sender);
        if !self.send_raw(&build(id.clone())) {
            self.waiters.lock().unwrap().remove(&id);
            bail!("offline");
        }
        match tokio::time::timeout(REQUEST_TIMEOUT, receiver).await {
            Ok(Ok(message)) => Ok(message),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => {
                self.waiters.lock().unwrap().remove(&id);
                bail!("request timed out")
            }
        }
    }

    pub async fn index_pull(&self, after: i64) -> Result<(i64, Vec<Entry>)> {
        let (sender, receiver) = oneshot::channel();
        *self.index_waiter.lock().unwrap() = Some(sender);
        if !self.send_raw(&ClientMsg::IndexPull { after }) {
            bail!("offline");
        }
        match tokio::time::timeout(REQUEST_TIMEOUT, receiver).await {
            Ok(Ok(pulled)) => Ok(pulled),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => bail!("index pull timed out"),
        }
    }

    pub async fn pull(&self, doc: &str, after: i64) -> Result<PullResult> {
        let (sender, receiver) = oneshot::channel();
        self.pulls.lock().unwrap().insert(
            doc.to_string(),
            Collector {
                res: PullResult::default(),
                done: Some(sender),
            },
        );
        if !self.send_raw(&ClientMsg::Pull {
            doc: doc.to_string(),
            after,
        }) {
            self.pulls.lock().unwrap().remove(doc);
            bail!("offline");
        }
        match tokio::time::timeout(PULL_TIMEOUT, receiver).await {
            Ok(Ok(reader)) => Ok(reader),
            Ok(Err(_)) => bail!("disconnected"),
            Err(_) => {
                self.pulls.lock().unwrap().remove(doc);
                bail!("pull timed out")
            }
        }
    }

    pub fn is_open(&self) -> bool {
        !self.outbound.is_closed()
    }

    /// Returns the message when nobody on the connection side claims it.
    fn route(&self, message: ServerMsg) -> Option<ServerMsg> {
        if let Some(id) = msg_id(&message) {
            if let Some(w) = self.waiters.lock().unwrap().remove(id) {
                let _ = w.send(message);
                return None;
            }
            return Some(message);
        }
        match message {
            ServerMsg::Index { rev, entries } => {
                if let Some(w) = self.index_waiter.lock().unwrap().take() {
                    let _ = w.send((rev, entries));
                    return None;
                }
                Some(ServerMsg::Index { rev, entries })
            }
            ServerMsg::Update { doc, seq, data } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(collector) = pulls.get_mut(&doc) {
                    collector.res.updates.push((seq, data));
                    return None;
                }
                Some(ServerMsg::Update { doc, seq, data })
            }
            ServerMsg::Snapshot { doc, upto, data } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(collector) = pulls.get_mut(&doc) {
                    collector.res.snapshot = Some((upto, data));
                    return None;
                }
                Some(ServerMsg::Snapshot { doc, upto, data })
            }
            ServerMsg::Synced { doc, seq } => {
                let mut pulls = self.pulls.lock().unwrap();
                if let Some(mut collector) = pulls.remove(&doc) {
                    collector.res.synced_seq = seq;
                    if let Some(dir) = collector.done.take() {
                        let _ = dir.send(collector.res);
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
    let trimmed = base.trim_end_matches('/');
    let trimmed = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_string()
    };
    format!("{trimmed}{}", routes::WS)
}

pub fn backoff(attempt: u32) -> Duration {
    let first = RECONNECT_BASE.as_millis() as u64;
    let base = first
        .saturating_mul(1u64 << attempt.min(BACKOFF_MAX_SHIFT))
        .min(RECONNECT_CAP.as_millis() as u64);
    let jitter = rand::random::<u64>() % (base / 4 + 1);
    Duration::from_millis(base - base / 8 + jitter)
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const PULL_TIMEOUT: Duration = Duration::from_secs(120);
const REFRESH_TIMEOUT: Duration = Duration::from_secs(20);
const REFRESH_RETRY: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Doublings after which the reconnect delay is at the cap.
const BACKOFF_MAX_SHIFT: u32 = 6;

fn debug_msg(args: std::fmt::Arguments) {
    tracing::debug!("{args}");
}

enum Exit {
    Lost(String),
    Stopped,
}

/// One open, authenticated WebSocket with its timers.
struct Link<'a, S = Socket> {
    ws: S,
    conn: Arc<Conn>,
    out_rx: mpsc::UnboundedReceiver<String>,
    refresh_at: tokio::time::Instant,
    last_seen: tokio::time::Instant,
    auth: &'a crate::auth::Auth,
    events: &'a mpsc::UnboundedSender<Event>,
}

impl<T: AsyncRead + AsyncWrite + Unpin> Link<'_, WebSocketStream<T>> {
    async fn send_text(&mut self, frame_text: String) -> Result<(), String> {
        self.ws
            .send(Message::text(frame_text))
            .await
            .map_err(|_| "send failed".to_string())
    }

    async fn refresh(&mut self) -> Result<(), String> {
        match tokio::time::timeout(REFRESH_TIMEOUT, self.auth.fresh()).await {
            Ok(Ok(session)) => {
                self.refresh_at = session.refresh_at;
                let message = ClientMsg::Reauth {
                    session: session.token,
                };
                self.send_text(serde_json::to_string(&message).unwrap()).await
            }
            outcome => {
                let reason = match outcome {
                    Err(error) => error.to_string(),
                    Ok(result) => format!("{:#}", result.unwrap_err()),
                };
                tracing::warn!("session refresh failed: {reason}");
                self.refresh_at = tokio::time::Instant::now() + REFRESH_RETRY;
                Ok(())
            }
        }
    }

    fn on_text(&mut self, frame_text: &str) {
        match serde_json::from_str::<ServerMsg>(frame_text) {
            Ok(ServerMsg::Pong) => {}
            Ok(ServerMsg::Reauthed { .. }) => debug_msg(format_args!("session refreshed")),
            Ok(message) => {
                if let Some(message) = self.conn.route(message) {
                    let _ = self.events.send(Event::Server(message));
                }
            }
            Err(error) => debug_msg(format_args!("bad frame: {error}")),
        }
    }

    fn on_incoming(
        &mut self,
        incoming: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
    ) -> Result<(), String> {
        if matches!(incoming, Some(Ok(_))) {
            self.last_seen = tokio::time::Instant::now();
        }
        match incoming {
            Some(Ok(Message::Text(frame_text))) => {
                self.on_text(&frame_text);
                Ok(())
            }
            Some(Ok(Message::Close(_))) | None => Err("closed by server".to_string()),
            Some(Ok(_)) => Ok(()),
            Some(Err(error)) => Err(error.to_string()),
        }
    }

    async fn run(&mut self, stop: &mut tokio::sync::watch::Receiver<bool>) -> Exit {
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        loop {
            let step = tokio::select! {
                _ = stop.changed() => return Exit::Stopped,
                _ = ping.tick() => self.send_text(serde_json::to_string(&ClientMsg::Ping).unwrap()).await,
                _ = tokio::time::sleep_until(self.last_seen + DEAD_AFTER) => Err("no message from server".to_string()),
                _ = tokio::time::sleep_until(self.refresh_at) => self.refresh().await,
                out = self.out_rx.recv() => match out {
                    Some(frame_text) => self.send_text(frame_text).await,
                    None => Err("closed".to_string()),
                },
                incoming = self.ws.next() => self.on_incoming(incoming),
            };
            if let Err(reason) = step {
                return Exit::Lost(reason);
            }
        }
    }
}

/// Runs one connection until it is lost or `stop` fires. Returns false when stopped.
async fn serve_link(
    connected: (Socket, i64, String, tokio::time::Instant),
    auth: &crate::auth::Auth,
    events: &mpsc::UnboundedSender<Event>,
    stop: &mut tokio::sync::watch::Receiver<bool>,
) -> bool {
    let (ws, rev, epoch, refresh_at) = connected;
    let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
    let connection = Arc::new(Conn::new(out_tx));
    let _ = events.send(Event::Connected(connection.clone(), rev, epoch));
    let mut link = Link {
        ws,
        conn: connection.clone(),
        out_rx,
        refresh_at,
        last_seen: tokio::time::Instant::now(),
        auth,
        events,
    };
    let exit = link.run(stop).await;
    if matches!(exit, Exit::Stopped) {
        let _ = link.ws.close(None).await;
    }
    connection.fail_all();
    let _ = events.send(Event::Disconnected);
    match exit {
        Exit::Stopped => false,
        Exit::Lost(reason) => {
            tracing::info!("connection lost: {reason}");
            true
        }
    }
}

/// Keeps one authenticated WebSocket open. Reports what happens as events. Stops when `stop` fires.
pub async fn run_connection(
    base: String,
    auth: Arc<crate::auth::Auth>,
    events: mpsc::UnboundedSender<Event>,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let url = ws_url(&base);
    let mut attempt: u32 = 0;
    let mut fresh = false;
    loop {
        if *stop.borrow() {
            return;
        }
        let connect = tokio::select! {
            res = connect_and_auth(&url, &auth, fresh) => res,
            _ = stop.changed() => return,
        };
        match connect {
            Ok(connected) => {
                attempt = 0;
                fresh = false;
                if !serve_link(connected, &auth, &events, &mut stop).await {
                    return;
                }
            }
            Err(error) => {
                let _ = events.send(Event::ConnectFailed(format!("{error:#}")));
                attempt += 1;
                fresh = true;
            }
        }
        let wait = backoff(attempt);
        debug_msg(format_args!("reconnecting in {wait:?}"));
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stop.changed() => return,
        }
    }
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_and_auth(
    url: &str,
    auth: &crate::auth::Auth,
    fresh: bool,
) -> Result<(Socket, i64, String, tokio::time::Instant)> {
    let logged_in = if fresh {
        auth.fresh().await?
    } else {
        auth.session().await?
    };
    let (mut ws, _) = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        tokio_tungstenite::connect_async_with_config(
            url,
            Some(
                WebSocketConfig::default()
                    .max_frame_size(Some(MAX_FRAME_BYTES))
                    .max_message_size(Some(MAX_FRAME_BYTES)),
            ),
            false,
        ),
    )
    .await
    .map_err(|_| anyhow!("connect timed out"))??;
    ws.send(Message::text(serde_json::to_string(&ClientMsg::Auth {
        session: logged_in.token,
    })?))
    .await?;
    let welcome = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        while let Some(message) = ws.next().await {
            if let Message::Text(frame_text) = message? {
                return Ok::<_, anyhow::Error>(serde_json::from_str::<ServerMsg>(&frame_text)?);
            }
        }
        bail!("closed before ready (bad session?)")
    })
    .await
    .map_err(|_| anyhow!("no ready from server"))??;
    match welcome {
        ServerMsg::Ready { rev, epoch } => Ok((ws, rev, epoch, logged_in.refresh_at)),
        other => bail!("unexpected first frame: {other:?}"),
    }
}

// ---------- HTTP ----------

#[derive(Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
    auth: Option<Arc<crate::auth::Auth>>,
}

impl Api {
    pub fn new(base: &str, auth: Option<Arc<crate::auth::Auth>>) -> Api {
        Api {
            http: crate::auth::http_client(),
            base: base.trim_end_matches('/').to_string(),
            auth,
        }
    }

    /// Sends with the current session. On 401 it logs in again and retries one time.
    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        build: impl Fn(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response> {
        let mut fresh = false;
        loop {
            let mut response = build(
                self.http
                    .request(method.clone(), format!("{}{}", self.base, path)),
            );
            if let Some(provider) = &self.auth {
                let session_token = if fresh {
                    provider.fresh().await?
                } else {
                    provider.session().await?
                };
                response = response.bearer_auth(session_token.token);
            }
            let resp = response.send().await?;
            if resp.status() == 401 && self.auth.is_some() && !fresh {
                fresh = true;
                continue;
            }
            return Ok(resp);
        }
    }

    async fn req(&self, method: reqwest::Method, path: &str) -> Result<reqwest::Response> {
        self.call(method, path, |response| response).await
    }

    pub async fn auth_config(&self) -> Result<AuthConfig> {
        let response = self.req(reqwest::Method::GET, routes::AUTH_CONFIG).await?;
        if response.status() != 200 {
            bail!("auth config request failed ({})", response.status());
        }
        Ok(response.json().await?)
    }

    pub async fn pair(&self, code: &str, name: &str, pubkey: &str) -> Result<PairResp> {
        let body = PairReq {
            code: code.to_string(),
            name: name.to_string(),
            pubkey: pubkey.to_string(),
        };
        let response = self
            .call(reqwest::Method::POST, routes::PAIR, |response| response.json(&body))
            .await?;
        if response.status() != 200 {
            bail!("pairing failed ({})", response.status());
        }
        Ok(response.json().await?)
    }

    pub async fn get_vault(&self) -> Result<VaultInfo> {
        let response = self.req(reqwest::Method::GET, routes::VAULT).await?;
        if response.status() != 200 {
            bail!("vault request failed ({})", response.status());
        }
        Ok(response.json().await?)
    }

    pub async fn put_vault(&self, salt: &str, kdf: KdfParams, key_check: &str) -> Result<bool> {
        let body = VaultInit {
            salt: salt.to_string(),
            kdf,
            key_check: key_check.to_string(),
        };
        let response = self
            .call(reqwest::Method::PUT, routes::VAULT, |response| response.json(&body))
            .await?;
        match response.status().as_u16() {
            204 => Ok(true),
            409 => Ok(false),
            text => bail!("vault init failed ({text})"),
        }
    }

    pub async fn blob_exists(&self, content_hash: &str) -> Result<bool> {
        Ok(self
            .req(reqwest::Method::HEAD, &routes::blob(content_hash))
            .await?
            .status()
            == 200)
    }

    pub async fn put_blob(&self, content_hash: &str, data: bytes::Bytes) -> Result<()> {
        if self.blob_exists(content_hash).await? {
            return Ok(());
        }
        let response = self
            .call(reqwest::Method::PUT, &routes::blob(content_hash), |response| {
                response.body(data.clone())
            })
            .await?;
        if response.status() != 204 {
            bail!("blob upload failed ({})", response.status());
        }
        Ok(())
    }

    /// Downloads into one buffer. Waits for memory budget (in KiB) before it reads the body.
    pub async fn get_blob_budgeted(
        &self,
        content_hash: &str,
        budget: &Arc<tokio::sync::Semaphore>,
        max_kb: usize,
    ) -> Result<(Vec<u8>, tokio::sync::OwnedSemaphorePermit)> {
        let mut response = self.req(reqwest::Method::GET, &routes::blob(content_hash)).await?;
        if response.status() != 200 {
            bail!("blob download failed ({})", response.status());
        }
        let limit = MAX_BLOB_BYTES;
        let len = blob_len(&response)?;
        let key_b = (len / 1024 + 1).min(max_kb) as u32;
        let permit = budget.clone().acquire_many_owned(key_b).await?;
        let mut out = Vec::with_capacity(len);
        while let Some(chunk) = response.chunk().await? {
            if out.len() + chunk.len() > limit {
                bail!("blob is larger than {limit} bytes");
            }
            out.extend_from_slice(&chunk);
        }
        Ok((out, permit))
    }

    pub async fn get_blob(&self, content_hash: &str) -> Result<Vec<u8>> {
        let mut response = self.req(reqwest::Method::GET, &routes::blob(content_hash)).await?;
        if response.status() != 200 {
            bail!("blob download failed ({})", response.status());
        }
        let limit = MAX_BLOB_BYTES;
        let len = blob_len(&response)?;
        let mut out = Vec::with_capacity(len);
        while let Some(chunk) = response.chunk().await? {
            if out.len() + chunk.len() > limit {
                bail!("blob is larger than {limit} bytes");
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }
}

/// Largest sealed blob a client accepts: the server limit plus the seal overhead.
pub const MAX_BLOB_BYTES: usize = obsink_protocol::http::MAX_BLOB_BYTES + obsink_protocol::envelope::OVERHEAD;

/// The size of the body from `content-length`. A response without it is refused, so the memory budget uses the real size.
fn blob_len(response: &reqwest::Response) -> Result<usize> {
    let Some(len) = response.content_length() else {
        bail!("blob response has no content-length");
    };
    let len = len as usize;
    if len > MAX_BLOB_BYTES {
        bail!("blob is larger than {MAX_BLOB_BYTES} bytes");
    }
    Ok(len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Pairing};
    use tokio_tungstenite::tungstenite::protocol::Role;

    #[test]
    fn urls_and_backoff() {
        assert_eq!(ws_url("http://h:1/"), "ws://h:1/ws");
        assert_eq!(ws_url("https://h"), "wss://h/ws");
        for a in 0..10 {
            let d = backoff(a);
            assert!(
                d >= Duration::from_millis(437) && d <= Duration::from_millis(33_750),
                "{d:?}"
            );
        }
        assert!(backoff(0) < Duration::from_millis(600));
        assert!(backoff(6) >= Duration::from_millis(26_250));
    }

    #[tokio::test(start_paused = true)]
    async fn link_closes_only_after_silence() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config::new(Some(dir.path().to_path_buf()));
        config
            .save_pairing(&Pairing {
                server: "http://h".into(),
                device_id: "d".into(),
                device_name: "d".into(),
                method: "device_key".into(),
                oidc: None,
            })
            .unwrap();
        let auth = crate::auth::Auth::load(&config).unwrap();
        let (client_io, server_io) = tokio::io::duplex(4096);
        let client = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let mut server = WebSocketStream::from_raw_socket(server_io, Role::Server, None).await;
        let (events, _events_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let (_stop_tx, mut stop) = tokio::sync::watch::channel(false);
        let start = tokio::time::Instant::now();
        let mut link = Link {
            ws: client,
            conn: Arc::new(Conn::new(out_tx)),
            out_rx,
            refresh_at: start + Duration::from_secs(3600),
            last_seen: start,
            auth: &auth,
            events: &events,
        };
        let almost = DEAD_AFTER - Duration::from_secs(1);
        let peer = async {
            for _ in 0..3 {
                tokio::time::sleep(almost).await;
                server.send(Message::text(r#"{"t":"pong"}"#)).await.unwrap();
            }
            std::future::pending::<()>().await
        };
        let exit = tokio::select! {
            exit = link.run(&mut stop) => exit,
            () = peer => unreachable!(),
        };
        assert!(matches!(exit, Exit::Lost(reason) if reason == "no message from server"));
        assert_eq!(start.elapsed().as_secs(), (almost * 3 + DEAD_AFTER).as_secs());
    }

    #[tokio::test]
    async fn pull_collects_and_routes() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let connection = Arc::new(Conn::new(tx));
        let pull_connection = connection.clone();
        let h = tokio::spawn(async move { pull_connection.pull("d1", 0).await.unwrap() });
        let sent = rx.recv().await.unwrap();
        assert!(sent.contains("\"pull\""));
        assert!(
            connection.route(ServerMsg::Snapshot {
                doc: "d1".into(),
                upto: 3,
                data: "s".into()
            })
            .is_none()
        );
        assert!(
            connection.route(ServerMsg::Update {
                doc: "d1".into(),
                seq: 4,
                data: "u".into()
            })
            .is_none()
        );
        assert!(
            connection.route(ServerMsg::Update {
                doc: "other".into(),
                seq: 1,
                data: "u".into()
            })
            .is_some()
        );
        assert!(
            connection.route(ServerMsg::Synced {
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
