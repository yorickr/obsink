use crate::db::PutError;
use crate::{AppState, Event};
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use crate::auth::Session;
use obsink_protocol::frames::{
    AUDIT_CLIENT_KINDS, AUDIT_PAYLOAD_MAX, BlobVersionInfo, ClientMsg, Entry, ServerMsg,
};
use obsink_protocol::ids::{FILE_ID_HEX, is_hex, valid_entry};
use obsink_protocol::time::now_secs;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

static CONN_IDS: AtomicU64 = AtomicU64::new(1);

const MAX_QUEUED_EVENTS: usize = 1000;

#[derive(Clone)]
struct Outbox {
    inner: mpsc::UnboundedSender<(Message, bool)>,
    queued: Arc<AtomicUsize>,
}

impl Outbox {
    fn send(&self, msg: Message) {
        let _ = self.inner.send((msg, false));
    }

    fn send_event(&self, msg: Message) {
        self.queued.fetch_add(1, Ordering::Relaxed);
        let _ = self.inner.send((msg, true));
    }
}

pub async fn handler(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> Response {
    ws.max_frame_size(64 * 1024 * 1024)
        .max_message_size(64 * 1024 * 1024)
        .on_upgrade(move |sock| run(sock, state))
}

fn send(sender: &Outbox, msg: &ServerMsg) {
    sender.send(Message::text(serde_json::to_string(msg).unwrap()));
}

fn err(sender: &Outbox, id: &str, msg: &str) {
    send(
        sender,
        &ServerMsg::Error {
            id: id.into(),
            message: msg.into(),
        },
    );
}

async fn first_session(
    stream: &mut SplitStream<WebSocket>,
    state: &AppState,
) -> Option<(String, Session)> {
    let first_frame = tokio::time::timeout(Duration::from_secs(10), stream.next()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first_frame else {
        return None;
    };
    let Ok(ClientMsg::Auth { session }) = serde_json::from_str::<ClientMsg>(&text) else {
        return None;
    };
    state
        .auth
        .session(&state.db, &session)
        .map(|found| (session, found))
}

fn spawn_writer(
    mut sink: SplitSink<WebSocket, Message>,
    mut receiver: mpsc::UnboundedReceiver<(Message, bool)>,
    queued: Arc<AtomicUsize>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some((message, counted)) = receiver.recv().await {
            let sent = sink.send(message).await;
            if counted {
                queued.fetch_sub(1, Ordering::Relaxed);
            }
            if sent.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    })
}

fn event_frame(event: &Event, conn: u64) -> Option<ServerMsg> {
    match event {
        Event::Update {
            origin,
            doc,
            seq,
            data,
        } if *origin != conn => Some(ServerMsg::Update {
            doc: doc.clone(),
            seq: *seq,
            data: data.clone(),
        }),
        Event::Index { origin, entry } if *origin != conn => Some(ServerMsg::IndexEntry {
            entry: entry.clone(),
        }),
        Event::Awareness { origin, from, data } if *origin != conn => {
            Some(ServerMsg::Awareness {
                from: from.clone(),
                data: data.clone(),
            })
        }
        _ => None,
    }
}

fn spawn_forwarder(
    mut events: broadcast::Receiver<Arc<Event>>,
    outbox: Outbox,
    conn: u64,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) => {
                    let Some(msg) = event_frame(&event, conn) else {
                        continue;
                    };
                    if outbox.queued.load(Ordering::Relaxed) >= MAX_QUEUED_EVENTS {
                        outbox.send(Message::Close(None));
                        break;
                    }
                    outbox.send_event(Message::text(serde_json::to_string(&msg).unwrap()));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    outbox.send(Message::Close(None));
                    break;
                }
                Err(_) => break,
            }
        }
    })
}

fn is_oversize_error(error: &axum::Error) -> bool {
    let text = format!("{error} {error:?}").to_lowercase();
    text.contains("too long") || text.contains("toolong") || text.contains("limit")
}

/// Handles one text frame. Returns false when the connection must close.
fn handle_text(
    state: &AppState,
    ctx: &Ctx,
    login: &mut (String, Session),
    text: &str,
) -> bool {
    match serde_json::from_str::<ClientMsg>(text) {
        Ok(ClientMsg::Reauth { session }) => match state.auth.session(&state.db, &session) {
            Some(found) if found.device == ctx.device && found.method == login.1.method => {
                send(ctx.sender, &ServerMsg::Reauthed { expires: found.expires });
                *login = (session, found);
                true
            }
            _ => {
                state.audit(ctx.device, "reauth_fail", None, None, None);
                false
            }
        },
        Ok(msg) => {
            if state.auth.session(&state.db, &login.0).is_none() {
                return false;
            }
            handle(state, ctx.conn, ctx.device, ctx.sender, msg);
            true
        }
        Err(_) => {
            err(ctx.sender, "", "bad message");
            true
        }
    }
}

async fn run(sock: WebSocket, state: Arc<AppState>) {
    let (mut sink, mut stream) = sock.split();
    let Some(mut login) = first_session(&mut stream, &state).await else {
        let _ = sink.close().await;
        return;
    };
    let device = login.1.device.clone();
    let conn = CONN_IDS.fetch_add(1, Ordering::Relaxed);
    let (inner, receiver) = mpsc::unbounded_channel::<(Message, bool)>();
    let queued = Arc::new(AtomicUsize::new(0));
    let sender = Outbox {
        inner,
        queued: queued.clone(),
    };
    let writer = spawn_writer(sink, receiver, queued);
    let forwarder = spawn_forwarder(state.tx.subscribe(), sender.clone(), conn);

    state.audit(&device, "connect", None, None, None);
    send(
        &sender,
        &ServerMsg::Ready {
            rev: state.db.index_rev(),
            epoch: state.db.epoch(),
        },
    );
    let ctx = Ctx {
        state: &state,
        conn,
        device: &device,
        sender: &sender,
    };
    loop {
        let expiry = tokio::time::sleep_until(tokio::time::Instant::from_std(login.1.deadline));
        let frame = tokio::select! {
            frame = stream.next() => frame,
            _ = expiry => break,
        };
        let text = match frame {
            Some(Ok(Message::Text(text))) => text,
            Some(Err(error)) => {
                if is_oversize_error(&error) {
                    state.audit(&device, "oversize", None, None, None);
                }
                break;
            }
            Some(Ok(Message::Close(_))) | None => break,
            Some(Ok(_)) => continue,
        };
        if !handle_text(&state, &ctx, &mut login, &text) {
            break;
        }
    }
    state.audit(&device, "disconnect", None, None, None);
    forwarder.abort();
    drop(sender);
    let _ = writer.await;
}

fn decode(sender: &Outbox, id: &str, data: &str) -> Option<Vec<u8>> {
    match B64.decode(data) {
        Ok(bytes) => Some(bytes),
        Err(_) => {
            err(sender, id, "bad base64");
            None
        }
    }
}

struct Ctx<'a> {
    state: &'a AppState,
    conn: u64,
    device: &'a str,
    sender: &'a Outbox,
}

fn handle(state: &AppState, conn: u64, device: &str, sender: &Outbox, msg: ClientMsg) {
    let ctx = Ctx {
        state,
        conn,
        device,
        sender,
    };
    match msg {
        ClientMsg::Auth { .. } | ClientMsg::Reauth { .. } => {}
        ClientMsg::Ping => send(sender, &ServerMsg::Pong),
        ClientMsg::Pull { doc, after } => handle_pull(&ctx, doc, after),
        ClientMsg::Push { id, doc, data } => handle_push(&ctx, id, doc, data),
        ClientMsg::Snapshot {
            id,
            doc,
            upto,
            data,
        } => handle_snapshot(&ctx, id, doc, upto, data),
        ClientMsg::Versions { id, doc } => {
            let list = state.db.list_versions(&doc);
            send(sender, &ServerMsg::Versions { id, doc, list });
        }
        ClientMsg::GetSnapshot { id, doc, upto } => match state.db.get_snapshot(&doc, upto) {
            Some(data) => send(
                sender,
                &ServerMsg::SnapshotData {
                    id,
                    doc,
                    upto,
                    data: B64.encode(data),
                },
            ),
            None => err(sender, &id, "no such snapshot"),
        },
        ClientMsg::BlobVersions { id, file } => handle_blob_versions(&ctx, id, file),
        ClientMsg::IndexPull { after } => {
            let (rev, entries) = state.db.index_since(after);
            send(sender, &ServerMsg::Index { rev, entries });
        }
        ClientMsg::IndexPut { id, entry } => handle_index_put(&ctx, id, entry),
        ClientMsg::AuditPut { id, kind, payload } => handle_audit_put(&ctx, id, kind, payload),
        ClientMsg::AuditPull { id, after, limit } => {
            let rows = state.db.audit_since(after, 0, limit.clamp(1, 5000));
            let devices = state.db.audit_devices();
            send(sender, &ServerMsg::Audit { id, rows, devices });
        }
        ClientMsg::Awareness { data } => {
            let _ = state.tx.send(Arc::new(Event::Awareness {
                origin: conn,
                from: device.to_string(),
                data,
            }));
        }
    }
}

fn handle_blob_versions(ctx: &Ctx, id: String, file: String) {
    let list = ctx
        .state
        .db
        .blob_versions(&file)
        .into_iter()
        .map(|version| BlobVersionInfo {
            rev: version.rev,
            blob: version.blob,
            meta: version.meta,
            created: version.created,
            size: version.size,
        })
        .collect();
    send(ctx.sender, &ServerMsg::BlobVersions { id, file, list });
}

fn handle_pull(ctx: &Ctx, doc: String, after: i64) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(ctx.sender, "", "bad doc id");
    }
    let pulled = ctx.state.db.pull(&doc, after);
    if let Some((upto, data)) = pulled.snapshot {
        send(
            ctx.sender,
            &ServerMsg::Snapshot {
                doc: doc.clone(),
                upto,
                data: B64.encode(data),
            },
        );
    }
    for (seq, data) in pulled.updates {
        send(
            ctx.sender,
            &ServerMsg::Update {
                doc: doc.clone(),
                seq,
                data: B64.encode(data),
            },
        );
    }
    send(ctx.sender, &ServerMsg::Synced { doc, seq: pulled.seq });
}

fn handle_push(ctx: &Ctx, id: String, doc: String, data: String) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(ctx.sender, &id, "bad doc id");
    }
    let Some(bytes) = decode(ctx.sender, &id, &data) else {
        return;
    };
    let seq = ctx.state.db.push_update(&doc, &bytes, now_secs());
    ctx.state.audit(
        ctx.device,
        "push",
        Some(&doc),
        Some(seq),
        Some(bytes.len() as i64),
    );
    let _ = ctx.state.tx.send(Arc::new(Event::Update {
        origin: ctx.conn,
        doc: doc.clone(),
        seq,
        data,
    }));
    send(
        ctx.sender,
        &ServerMsg::Ack {
            id,
            doc: Some(doc),
            seq: Some(seq),
            rev: None,
        },
    );
}

fn handle_snapshot(ctx: &Ctx, id: String, doc: String, upto: i64, data: String) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(ctx.sender, &id, "bad doc id");
    }
    let Some(bytes) = decode(ctx.sender, &id, &data) else {
        return;
    };
    let stored = ctx.state.db.put_snapshot(
        &doc,
        upto,
        &bytes,
        now_secs(),
        ctx.state.cfg.snapshot_retention,
    );
    match stored {
        Ok(()) => {
            ctx.state.audit(
                ctx.device,
                "snapshot",
                Some(&doc),
                Some(upto),
                Some(bytes.len() as i64),
            );
            send(
                ctx.sender,
                &ServerMsg::Ack {
                    id,
                    doc: Some(doc),
                    seq: Some(upto),
                    rev: None,
                },
            )
        }
        Err(reason) => err(ctx.sender, &id, reason),
    }
}

fn handle_index_put(ctx: &Ctx, id: String, entry: Entry) {
    if let Err(reason) = valid_entry(&entry) {
        return err(ctx.sender, &id, reason);
    }
    if B64.decode(&entry.meta).is_err() {
        return err(ctx.sender, &id, "bad base64");
    }
    match ctx.state.db.index_put(&entry, now_secs()) {
        Ok(stored) => {
            let rev = stored.rev;
            ctx.state
                .audit(ctx.device, "index_put", Some(&stored.file), rev, None);
            let _ = ctx.state.tx.send(Arc::new(Event::Index {
                origin: ctx.conn,
                entry: stored,
            }));
            send(
                ctx.sender,
                &ServerMsg::Ack {
                    id,
                    doc: None,
                    seq: None,
                    rev,
                },
            );
        }
        Err(PutError::Conflict(file)) => {
            ctx.state
                .audit(ctx.device, "path_conflict", Some(&entry.file), None, None);
            send(
                ctx.sender,
                &ServerMsg::Reject {
                    id,
                    reason: "path_conflict".into(),
                    file,
                },
            )
        }
        Err(PutError::Invalid(reason)) => err(ctx.sender, &id, reason),
    }
}

fn handle_audit_put(ctx: &Ctx, id: String, kind: String, payload: String) {
    if !AUDIT_CLIENT_KINDS.contains(&kind.as_str()) {
        return err(ctx.sender, &id, "bad audit kind");
    }
    let Some(bytes) = decode(ctx.sender, &id, &payload) else {
        return;
    };
    if bytes.len() > AUDIT_PAYLOAD_MAX {
        return err(ctx.sender, &id, "audit payload too large");
    }
    ctx.state
        .audit_row(ctx.device, &kind, None, None, None, Some(&bytes));
    send(
        ctx.sender,
        &ServerMsg::Ack {
            id,
            doc: None,
            seq: None,
            rev: None,
        },
    );
}
