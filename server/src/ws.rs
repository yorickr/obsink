use crate::db::PutError;
use crate::{AppState, Event};
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::{SinkExt, StreamExt};
use obsink_protocol::frames::{ClientMsg, ServerMsg};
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

    send(
        &tx,
        &ServerMsg::Ready {
            rev: state.db.index_rev(),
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
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            Some(Ok(_)) => continue,
        };
        match serde_json::from_str::<ClientMsg>(&text) {
            Ok(ClientMsg::Reauth { session }) => match state.auth.session(&state.db, &session) {
                Some(s) if s.device == device && s.method == sess.method => {
                    send(&tx, &ServerMsg::Reauthed { expires: s.expires });
                    (token, sess) = (session, s);
                }
                _ => break,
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

fn handle(
    state: &AppState,
    conn: u64,
    device: &str,
    tx: &Tx,
    msg: ClientMsg,
) {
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
                Ok(()) => send(
                    tx,
                    &ServerMsg::Ack {
                        id,
                        doc: Some(doc),
                        seq: Some(upto),
                        rev: None,
                    },
                ),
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
            match state.db.index_put(&entry) {
                Ok(e) => {
                    let rev = e.rev;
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
                Err(PutError::Conflict(file)) => send(
                    tx,
                    &ServerMsg::Reject {
                        id,
                        reason: "path_conflict".into(),
                        file,
                    },
                ),
                Err(PutError::Invalid(m)) => err(tx, &id, m),
            }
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
