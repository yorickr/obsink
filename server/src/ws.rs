use crate::db::PutError;
use crate::{AppState, Event};
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use obsink_protocol::frames::{
    AUDIT_CLIENT_KINDS, AUDIT_PAYLOAD_MAX, BlobVersionInfo, ClientMsg, ServerMsg,
};
use obsink_protocol::ids::{FILE_ID_HEX, is_hex, valid_entry};
use obsink_protocol::time::now_secs;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};

static CONN_IDS: AtomicU64 = AtomicU64::new(1);

const MAX_QUEUED_EVENTS: usize = 1000;

#[derive(Clone)]
struct Tx {
    inner: mpsc::UnboundedSender<(Message, bool)>,
    queued: Arc<AtomicUsize>,
}

impl Tx {
    fn send(&self, m: Message) {
        let _ = self.inner.send((m, false));
    }

    fn send_event(&self, m: Message) {
        self.queued.fetch_add(1, Ordering::Relaxed);
        let _ = self.inner.send((m, true));
    }
}

pub async fn handler(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> Response {
    ws.max_frame_size(64 * 1024 * 1024)
        .max_message_size(64 * 1024 * 1024)
        .on_upgrade(move |sock| run(sock, state))
}

fn send(tx: &Tx, m: &ServerMsg) {
    tx.send(Message::text(serde_json::to_string(m).unwrap()));
}

fn err(tx: &Tx, id: &str, msg: &str) {
    send(
        tx,
        &ServerMsg::Error {
            id: id.into(),
            message: msg.into(),
        },
    );
}

async fn run(sock: WebSocket, state: Arc<AppState>) {
    let (mut sink, mut stream) = sock.split();
    let first = tokio::time::timeout(Duration::from_secs(10), stream.next()).await;
    let auth = match first {
        Ok(Some(Ok(Message::Text(t)))) => match serde_json::from_str::<ClientMsg>(&t) {
            Ok(ClientMsg::Auth { session }) => state
                .auth
                .session(&state.db, &session)
                .map(|s| (session, s)),
            _ => None,
        },
        _ => None,
    };
    let Some((mut token, mut sess)) = auth else {
        let _ = sink.close().await;
        return;
    };
    let device = sess.device.clone();
    let conn = CONN_IDS.fetch_add(1, Ordering::Relaxed);
    let mut events = state.tx.subscribe();
    let (itx, mut rx) = mpsc::unbounded_channel::<(Message, bool)>();
    let queued = Arc::new(AtomicUsize::new(0));
    let tx = Tx {
        inner: itx,
        queued: queued.clone(),
    };

    let writer = tokio::spawn(async move {
        while let Some((m, counted)) = rx.recv().await {
            let sent = sink.send(m).await;
            if counted {
                queued.fetch_sub(1, Ordering::Relaxed);
            }
            if sent.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let fwd_tx = tx.clone();
    let forwarder = tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(ev) => {
                    let msg = match &*ev {
                        Event::Update {
                            origin,
                            doc,
                            seq,
                            data,
                        } if *origin != conn => ServerMsg::Update {
                            doc: doc.clone(),
                            seq: *seq,
                            data: data.clone(),
                        },
                        Event::Index { origin, entry } if *origin != conn => {
                            ServerMsg::IndexEntry {
                                entry: entry.clone(),
                            }
                        }
                        Event::Awareness { origin, from, data } if *origin != conn => {
                            ServerMsg::Awareness {
                                from: from.clone(),
                                data: data.clone(),
                            }
                        }
                        _ => continue,
                    };
                    if fwd_tx.queued.load(Ordering::Relaxed) >= MAX_QUEUED_EVENTS {
                        fwd_tx.send(Message::Close(None));
                        break;
                    }
                    fwd_tx.send_event(Message::text(serde_json::to_string(&msg).unwrap()));
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    fwd_tx.send(Message::Close(None));
                    break;
                }
                Err(_) => break,
            }
        }
    });

    state.audit(&device, "connect", None, None, None);
    send(
        &tx,
        &ServerMsg::Ready {
            rev: state.db.index_rev(),
            epoch: state.db.epoch(),
        },
    );

    loop {
        let expiry = tokio::time::sleep_until(tokio::time::Instant::from_std(sess.deadline));
        let m = tokio::select! {
            m = stream.next() => m,
            _ = expiry => break,
        };
        let text = match m {
            Some(Ok(Message::Text(t))) => t,
            Some(Err(e)) => {
                let msg = format!("{e} {e:?}").to_lowercase();
                if msg.contains("too long") || msg.contains("toolong") || msg.contains("limit") {
                    state.audit(&device, "oversize", None, None, None);
                }
                break;
            }
            Some(Ok(Message::Close(_))) | None => break,
            Some(Ok(_)) => continue,
        };
        match serde_json::from_str::<ClientMsg>(&text) {
            Ok(ClientMsg::Reauth { session }) => match state.auth.session(&state.db, &session) {
                Some(s) if s.device == device && s.method == sess.method => {
                    send(&tx, &ServerMsg::Reauthed { expires: s.expires });
                    (token, sess) = (session, s);
                }
                _ => {
                    state.audit(&device, "reauth_fail", None, None, None);
                    break;
                }
            },
            Ok(msg) => {
                if state.auth.session(&state.db, &token).is_none() {
                    break;
                }
                handle(&state, conn, &device, &tx, msg)
            }
            Err(_) => err(&tx, "", "bad message"),
        }
    }
    state.audit(&device, "disconnect", None, None, None);
    forwarder.abort();
    drop(tx);
    let _ = writer.await;
}

fn decode(tx: &Tx, id: &str, data: &str) -> Option<Vec<u8>> {
    match B64.decode(data) {
        Ok(d) => Some(d),
        Err(_) => {
            err(tx, id, "bad base64");
            None
        }
    }
}

fn handle(state: &AppState, conn: u64, device: &str, tx: &Tx, msg: ClientMsg) {
    match msg {
        ClientMsg::Auth { .. } | ClientMsg::Reauth { .. } => {}
        ClientMsg::Ping => send(tx, &ServerMsg::Pong),
        ClientMsg::Pull { doc, after } => {
            if !is_hex(&doc, FILE_ID_HEX) {
                return err(tx, "", "bad doc id");
            }
            let r = state.db.pull(&doc, after);
            if let Some((upto, data)) = r.snapshot {
                send(
                    tx,
                    &ServerMsg::Snapshot {
                        doc: doc.clone(),
                        upto,
                        data: B64.encode(data),
                    },
                );
            }
            for (seq, data) in r.updates {
                send(
                    tx,
                    &ServerMsg::Update {
                        doc: doc.clone(),
                        seq,
                        data: B64.encode(data),
                    },
                );
            }
            send(tx, &ServerMsg::Synced { doc, seq: r.seq });
        }
        ClientMsg::Push { id, doc, data } => {
            if !is_hex(&doc, FILE_ID_HEX) {
                return err(tx, &id, "bad doc id");
            }
            let Some(bytes) = decode(tx, &id, &data) else {
                return;
            };
            let seq = state.db.push_update(&doc, &bytes, now_secs());
            state.audit(
                device,
                "push",
                Some(&doc),
                Some(seq),
                Some(bytes.len() as i64),
            );
            let _ = state.tx.send(Arc::new(Event::Update {
                origin: conn,
                doc: doc.clone(),
                seq,
                data,
            }));
            send(
                tx,
                &ServerMsg::Ack {
                    id,
                    doc: Some(doc),
                    seq: Some(seq),
                    rev: None,
                },
            );
        }
        ClientMsg::Snapshot {
            id,
            doc,
            upto,
            data,
        } => {
            if !is_hex(&doc, FILE_ID_HEX) {
                return err(tx, &id, "bad doc id");
            }
            let Some(bytes) = decode(tx, &id, &data) else {
                return;
            };
            match state.db.put_snapshot(
                &doc,
                upto,
                &bytes,
                now_secs(),
                state.cfg.snapshot_retention,
            ) {
                Ok(()) => {
                    state.audit(
                        device,
                        "snapshot",
                        Some(&doc),
                        Some(upto),
                        Some(bytes.len() as i64),
                    );
                    send(
                        tx,
                        &ServerMsg::Ack {
                            id,
                            doc: Some(doc),
                            seq: Some(upto),
                            rev: None,
                        },
                    )
                }
                Err(m) => err(tx, &id, m),
            }
        }
        ClientMsg::Versions { id, doc } => {
            let list = state.db.list_versions(&doc);
            send(tx, &ServerMsg::Versions { id, doc, list });
        }
        ClientMsg::GetSnapshot { id, doc, upto } => match state.db.get_snapshot(&doc, upto) {
            Some(d) => send(
                tx,
                &ServerMsg::SnapshotData {
                    id,
                    doc,
                    upto,
                    data: B64.encode(d),
                },
            ),
            None => err(tx, &id, "no such snapshot"),
        },
        ClientMsg::BlobVersions { id, file } => {
            let list = state
                .db
                .blob_versions(&file)
                .into_iter()
                .map(|v| BlobVersionInfo {
                    rev: v.rev,
                    blob: v.blob,
                    meta: v.meta,
                    created: v.created,
                    size: v.size,
                })
                .collect();
            send(tx, &ServerMsg::BlobVersions { id, file, list });
        }
        ClientMsg::IndexPull { after } => {
            let (rev, entries) = state.db.index_since(after);
            send(tx, &ServerMsg::Index { rev, entries });
        }
        ClientMsg::IndexPut { id, entry } => {
            if let Err(m) = valid_entry(&entry) {
                return err(tx, &id, m);
            }
            if B64.decode(&entry.meta).is_err() {
                return err(tx, &id, "bad base64");
            }
            match state.db.index_put(&entry, now_secs()) {
                Ok(e) => {
                    let rev = e.rev;
                    state.audit(device, "index_put", Some(&e.file), rev, None);
                    let _ = state.tx.send(Arc::new(Event::Index {
                        origin: conn,
                        entry: e,
                    }));
                    send(
                        tx,
                        &ServerMsg::Ack {
                            id,
                            doc: None,
                            seq: None,
                            rev,
                        },
                    );
                }
                Err(PutError::Conflict(file)) => {
                    state.audit(device, "path_conflict", Some(&entry.file), None, None);
                    send(
                        tx,
                        &ServerMsg::Reject {
                            id,
                            reason: "path_conflict".into(),
                            file,
                        },
                    )
                }
                Err(PutError::Invalid(m)) => err(tx, &id, m),
            }
        }
        ClientMsg::AuditPut { id, kind, payload } => {
            if !AUDIT_CLIENT_KINDS.contains(&kind.as_str()) {
                return err(tx, &id, "bad audit kind");
            }
            let Some(bytes) = decode(tx, &id, &payload) else {
                return;
            };
            if bytes.len() > AUDIT_PAYLOAD_MAX {
                return err(tx, &id, "audit payload too large");
            }
            state.audit_row(device, &kind, None, None, None, Some(&bytes));
            send(
                tx,
                &ServerMsg::Ack {
                    id,
                    doc: None,
                    seq: None,
                    rev: None,
                },
            );
        }
        ClientMsg::AuditPull { id, after, limit } => {
            let rows = state.db.audit_since(after, 0, limit.clamp(1, 5000));
            let devices = state.db.audit_devices();
            send(tx, &ServerMsg::Audit { id, rows, devices });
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
