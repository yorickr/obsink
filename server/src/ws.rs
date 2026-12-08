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
    AUDIT_PAYLOAD_MAX, AuditKind, BlobVersionInfo, ClientMsg, Entry, RejectReason, ServerMsg,
};
use obsink_protocol::ids::{FILE_ID_HEX, is_hex, valid_entry};
use obsink_protocol::time::now_secs;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tungstenite::error::CapacityError;

static CONN_IDS: AtomicU64 = AtomicU64::new(1);

const AUTH_FRAME_TIMEOUT: Duration = Duration::from_secs(10);
const BAD_DOC_ID: &str = "bad doc id";

#[derive(Clone)]
struct Outbox {
    inner: mpsc::UnboundedSender<(Message, bool)>,
    queued: Arc<AtomicUsize>,
}

impl Outbox {
    fn send(&self, message: Message) {
        let _ = self.inner.send((message, false));
    }

    fn send_event(&self, message: Message) {
        self.queued.fetch_add(1, Ordering::Relaxed);
        let _ = self.inner.send((message, true));
    }
}

pub async fn handler(ws: WebSocketUpgrade, State(app_state): State<Arc<AppState>>) -> Response {
    ws.max_frame_size(app_state.cfg.max_frame_bytes)
        .max_message_size(app_state.cfg.max_frame_bytes)
        .on_upgrade(move |sock| run(sock, app_state))
}

fn send(sender: &Outbox, message: &ServerMsg) {
    sender.send(Message::text(serde_json::to_string(message).unwrap()));
}

fn err(sender: &Outbox, id: &str, reason: &str) {
    send(
        sender,
        &ServerMsg::Error {
            id: id.into(),
            message: reason.into(),
        },
    );
}

async fn first_session(
    stream: &mut SplitStream<WebSocket>,
    state: &AppState,
) -> Option<(String, Session)> {
    let first_frame = tokio::time::timeout(AUTH_FRAME_TIMEOUT, stream.next()).await;
    let Ok(Some(Ok(Message::Text(first_text)))) = first_frame else {
        return None;
    };
    let Ok(ClientMsg::Auth { session }) = serde_json::from_str::<ClientMsg>(&first_text) else {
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

fn event_frame(event: &Event, connection: u64) -> Option<ServerMsg> {
    match event {
        Event::Update {
            origin,
            doc,
            seq,
            data,
        } if *origin != connection => Some(ServerMsg::Update {
            doc: doc.clone(),
            seq: *seq,
            data: data.clone(),
        }),
        Event::Index { origin, entry } if *origin != connection => Some(ServerMsg::IndexEntry {
            entry: entry.clone(),
        }),
        Event::Awareness { origin, from, data } if *origin != connection => {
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
    connection: u64,
    max_queued: usize,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) => {
                    let Some(message) = event_frame(&event, connection) else {
                        continue;
                    };
                    if outbox.queued.load(Ordering::Relaxed) >= max_queued {
                        outbox.send(Message::Close(None));
                        break;
                    }
                    outbox.send_event(Message::text(serde_json::to_string(&message).unwrap()));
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

fn is_oversize_error(error: axum::Error) -> bool {
    let inner = error.into_inner();
    matches!(
        inner.downcast_ref::<tungstenite::Error>(),
        Some(tungstenite::Error::Capacity(CapacityError::MessageTooLong { .. }))
    )
}

/// Handles one text frame. Returns false when the connection must close.
fn handle_text(
    app_state: &AppState,
    context: &Ctx,
    login: &mut (String, Session),
    frame_text: &str,
) -> bool {
    match serde_json::from_str::<ClientMsg>(frame_text) {
        Ok(ClientMsg::Reauth { session }) => match app_state.auth.session(&app_state.db, &session) {
            Some(found) if found.device == context.device && found.method == login.1.method => {
                send(context.sender, &ServerMsg::Reauthed { expires: found.expires });
                *login = (session, found);
                true
            }
            _ => {
                app_state.audit(context.device, AuditKind::ReauthFail, None, None, None);
                false
            }
        },
        Ok(message) => {
            if app_state.auth.session(&app_state.db, &login.0).is_none() {
                return false;
            }
            handle(app_state, context.conn, context.device, context.sender, message);
            true
        }
        Err(_) => {
            err(context.sender, "", "bad message");
            true
        }
    }
}

async fn run(sock: WebSocket, app_state: Arc<AppState>) {
    let (mut sink, mut stream) = sock.split();
    let Some(mut login) = first_session(&mut stream, &app_state).await else {
        let _ = sink.close().await;
        return;
    };
    let device = login.1.device.clone();
    let connection = CONN_IDS.fetch_add(1, Ordering::Relaxed);
    let (inner, receiver) = mpsc::unbounded_channel::<(Message, bool)>();
    let queued = Arc::new(AtomicUsize::new(0));
    let sender = Outbox {
        inner,
        queued: queued.clone(),
    };
    let writer = spawn_writer(sink, receiver, queued);
    let forwarder = spawn_forwarder(app_state.tx.subscribe(), sender.clone(), connection, app_state.cfg.max_queued_events);

    app_state.audit(&device, AuditKind::Connect, None, None, None);
    send(
        &sender,
        &ServerMsg::Ready {
            rev: app_state.db.index_rev(),
            epoch: app_state.db.epoch(),
        },
    );
    let context = Ctx {
        app_state: &app_state,
        conn: connection,
        device: &device,
        sender: &sender,
    };
    loop {
        let expiry = tokio::time::sleep_until(tokio::time::Instant::from_std(login.1.deadline));
        let frame = tokio::select! {
            frame = stream.next() => frame,
            _ = expiry => break,
        };
        let frame_text = match frame {
            Some(Ok(Message::Text(frame_text))) => frame_text,
            Some(Err(error)) => {
                if is_oversize_error(error) {
                    app_state.audit(&device, AuditKind::Oversize, None, None, None);
                }
                break;
            }
            Some(Ok(Message::Close(_))) | None => break,
            Some(Ok(_)) => continue,
        };
        if !handle_text(&app_state, &context, &mut login, &frame_text) {
            break;
        }
    }
    app_state.audit(&device, AuditKind::Disconnect, None, None, None);
    forwarder.abort();
    drop(sender);
    let _ = writer.await;
}

fn decode(sender: &Outbox, id: &str, data: &str) -> Option<Vec<u8>> {
    match B64.decode(data) {
        Ok(decoded_bytes) => Some(decoded_bytes),
        Err(_) => {
            err(sender, id, "bad base64");
            None
        }
    }
}

struct Ctx<'a> {
    app_state: &'a AppState,
    conn: u64,
    device: &'a str,
    sender: &'a Outbox,
}

fn handle(app_state: &AppState, connection: u64, device: &str, sender: &Outbox, message: ClientMsg) {
    let context = Ctx {
        app_state,
        conn: connection,
        device,
        sender,
    };
    match message {
        ClientMsg::Auth { .. } | ClientMsg::Reauth { .. } => {}
        ClientMsg::Ping => send(sender, &ServerMsg::Pong),
        ClientMsg::Pull { doc, after } => handle_pull(&context, doc, after),
        ClientMsg::Push { id, doc, data } => handle_push(&context, id, doc, data),
        ClientMsg::Snapshot {
            id,
            doc,
            upto,
            data,
        } => handle_snapshot(&context, id, doc, upto, data),
        ClientMsg::Versions { id, doc } => {
            let list = app_state.db.list_versions(&doc);
            send(sender, &ServerMsg::Versions { id, doc, list });
        }
        ClientMsg::GetSnapshot { id, doc, upto } => match app_state.db.get_snapshot(&doc, upto) {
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
        ClientMsg::BlobVersions { id, file } => handle_blob_versions(&context, id, file),
        ClientMsg::IndexPull { after } => {
            let (rev, entries) = app_state.db.index_since(after);
            send(sender, &ServerMsg::Index { rev, entries });
        }
        ClientMsg::IndexPut { id, entry } => handle_index_put(&context, id, entry),
        ClientMsg::AuditPut { id, kind, payload } => handle_audit_put(&context, id, kind, payload),
        ClientMsg::AuditPull { id, after, limit } => {
            let rows = app_state.db.audit_since(after, 0, limit.clamp(1, app_state.cfg.audit_max_page));
            let devices = app_state.db.audit_devices();
            send(sender, &ServerMsg::Audit { id, rows, devices });
        }
        ClientMsg::Awareness { data } => {
            let _ = app_state.tx.send(Arc::new(Event::Awareness {
                origin: connection,
                from: device.to_string(),
                data,
            }));
        }
    }
}

fn handle_blob_versions(context: &Ctx, id: String, file: String) {
    let list = context
        .app_state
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
    send(context.sender, &ServerMsg::BlobVersions { id, file, list });
}

fn handle_pull(context: &Ctx, doc: String, after: i64) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(context.sender, "", BAD_DOC_ID);
    }
    let pulled = context.app_state.db.pull(&doc, after);
    if let Some((upto, data)) = pulled.snapshot {
        send(
            context.sender,
            &ServerMsg::Snapshot {
                doc: doc.clone(),
                upto,
                data: B64.encode(data),
            },
        );
    }
    for (seq, data) in pulled.updates {
        send(
            context.sender,
            &ServerMsg::Update {
                doc: doc.clone(),
                seq,
                data: B64.encode(data),
            },
        );
    }
    send(context.sender, &ServerMsg::Synced { doc, seq: pulled.seq });
}

fn handle_push(context: &Ctx, id: String, doc: String, data: String) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(context.sender, &id, BAD_DOC_ID);
    }
    let Some(update_bytes) = decode(context.sender, &id, &data) else {
        return;
    };
    let seq = context.app_state.db.push_update(&doc, &update_bytes, now_secs());
    context.app_state.audit(
        context.device,
        AuditKind::Push,
        Some(&doc),
        Some(seq),
        Some(update_bytes.len() as i64),
    );
    let _ = context.app_state.tx.send(Arc::new(Event::Update {
        origin: context.conn,
        doc: doc.clone(),
        seq,
        data,
    }));
    send(
        context.sender,
        &ServerMsg::Ack {
            id,
            doc: Some(doc),
            seq: Some(seq),
            rev: None,
        },
    );
}

fn handle_snapshot(context: &Ctx, id: String, doc: String, upto: i64, data: String) {
    if !is_hex(&doc, FILE_ID_HEX) {
        return err(context.sender, &id, BAD_DOC_ID);
    }
    let Some(snapshot_bytes) = decode(context.sender, &id, &data) else {
        return;
    };
    let stored = context.app_state.db.put_snapshot(
        &doc,
        upto,
        &snapshot_bytes,
        now_secs(),
        context.app_state.cfg.snapshot_retention,
    );
    match stored {
        Ok(()) => {
            context.app_state.audit(
                context.device,
                AuditKind::Snapshot,
                Some(&doc),
                Some(upto),
                Some(snapshot_bytes.len() as i64),
            );
            send(
                context.sender,
                &ServerMsg::Ack {
                    id,
                    doc: Some(doc),
                    seq: Some(upto),
                    rev: None,
                },
            )
        }
        Err(reason) => err(context.sender, &id, reason),
    }
}

fn handle_index_put(context: &Ctx, id: String, entry: Entry) {
    if let Err(reason) = valid_entry(&entry) {
        return err(context.sender, &id, reason);
    }
    if B64.decode(&entry.meta).is_err() {
        return err(context.sender, &id, "bad base64");
    }
    match context.app_state.db.index_put(&entry, now_secs()) {
        Ok(stored) => {
            let rev = stored.rev;
            context.app_state
                .audit(context.device, AuditKind::IndexPut, Some(&stored.file), rev, None);
            let _ = context.app_state.tx.send(Arc::new(Event::Index {
                origin: context.conn,
                entry: stored,
            }));
            send(
                context.sender,
                &ServerMsg::Ack {
                    id,
                    doc: None,
                    seq: None,
                    rev,
                },
            );
        }
        Err(PutError::Conflict(file)) => {
            context.app_state
                .audit(context.device, AuditKind::PathConflict, Some(&entry.file), None, None);
            send(
                context.sender,
                &ServerMsg::Reject {
                    id,
                    reason: RejectReason::PathConflict,
                    file,
                },
            )
        }
        Err(PutError::Invalid(reason)) => err(context.sender, &id, reason),
    }
}

fn handle_audit_put(context: &Ctx, id: String, kind: AuditKind, payload: String) {
    if !kind.is_client() {
        return err(context.sender, &id, "bad audit kind");
    }
    let Some(payload_bytes) = decode(context.sender, &id, &payload) else {
        return;
    };
    if payload_bytes.len() > AUDIT_PAYLOAD_MAX {
        return err(context.sender, &id, "audit payload too large");
    }
    context.app_state
        .audit_row(context.device, kind, None, None, None, Some(&payload_bytes));
    send(
        context.sender,
        &ServerMsg::Ack {
            id,
            doc: None,
            seq: None,
            rev: None,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::is_oversize_error;
    use tungstenite::error::CapacityError;

    #[test]
    fn is_oversize_for_a_message_too_long_error() {
        let error = tungstenite::Error::Capacity(CapacityError::MessageTooLong {
            size: 2,
            max_size: 1,
        });
        assert!(is_oversize_error(axum::Error::new(error)));
    }

    #[test]
    fn is_oversize_not_for_another_capacity_error() {
        let error = tungstenite::Error::Capacity(CapacityError::TooManyHeaders);
        assert!(!is_oversize_error(axum::Error::new(error)));
    }

    #[test]
    fn is_oversize_not_for_a_closed_connection() {
        let error = tungstenite::Error::ConnectionClosed;
        assert!(!is_oversize_error(axum::Error::new(error)));
    }

    #[test]
    fn is_oversize_not_for_an_io_error_with_limit_text() {
        let error = std::io::Error::other("frame limit reached");
        assert!(!is_oversize_error(axum::Error::new(error)));
    }
}
