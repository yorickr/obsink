use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use tokio::sync::{Semaphore, mpsc, watch};
use yrs::Doc;

use crate::audit::{self, Fields};
use crate::classify::{Classified, classify, classify_sized, format_for};
use crate::codec::{
    LOCAL, REMOTE, apply_update, detect_change, doc_sv, empty_sv, encode_diff, encode_full,
    new_doc_for_client, sv_advance_for, sv_merge, update_clients,
};
use crate::crypto::{Codec, Kind};
use crate::fs::{Root, Stat, sha256_file};
use crate::models::{
    Format, apply_file, apply_file_at, content_equal, merge_data, render_file, render_file_at,
};
use crate::paths::{base_of, dir_of, ext_of, fold_path, normalize_path};
use crate::store::{DocRow, FileRow, Store};
use crate::transport::{Conn, Event, b64d, b64e, run_connection};
use obsink_protocol::frames::{ClientMsg, Entry, ServerMsg, VersionInfo};
use obsink_protocol::ids::{FileType, new_file_id, sha256_hex};
use obsink_protocol::time::now_ms;

#[derive(Debug)]
pub struct Fatal {
    pub code: i32,
    pub msg: String,
}

impl std::fmt::Display for Fatal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.msg)
    }
}

impl std::error::Error for Fatal {}

pub fn fatal<T>(code: i32, msg: impl Into<String>) -> Result<T> {
    Err(Fatal {
        code,
        msg: msg.into(),
    }
    .into())
}

#[derive(Debug, Clone)]
pub enum Action {
    Restore { path: String, upto: Option<i64> },
    RestoreDeleted { path: String },
    Conflict { path: String, resolve: Resolve },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolve {
    KeepMine,
    KeepTheirs,
    KeepBoth,
}

pub struct EngineCfg {
    pub root: PathBuf,
    pub state_db: PathBuf,
    pub device_name: String,
    pub base_url: String,
    pub auth: Arc<crate::auth::Auth>,
    pub codec: Codec,
    pub once: bool,
    pub yes: bool,
    pub allow_mass_delete: bool,
    pub interactive: bool,
    pub max_parallel: usize,
    pub compact_after: i64,
    pub action: Option<Action>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsEvent {
    Changed(String),
    Removed(String),
    Renamed(String, String),
    Rescan,
}

#[derive(Clone)]
struct Rec {
    file: String,
    ftype: FileType,
    format: Option<Format>,
    path: String,
    path_key: String,
    blob: Option<String>,
    deleted: bool,
    rev: i64,
    last_hash: Option<String>,
    mtime_ms: i64,
    size: u64,
    synced_blob: Option<String>,
    blob_pending: bool,
}

impl Rec {
    fn row(&self) -> FileRow {
        FileRow {
            file: self.file.clone(),
            path: self.path.clone(),
            path_key: self.path_key.clone(),
            ftype: self.ftype.as_str().to_string(),
            blob: self.blob.clone(),
            deleted: self.deleted,
            rev: self.rev,
            last_hash: self.last_hash.clone(),
            mtime_ms: self.mtime_ms,
            size: self.size as i64,
            synced_blob: self.synced_blob.clone(),
            blob_pending: self.blob_pending,
        }
    }

    fn from_row(r: FileRow) -> Option<Rec> {
        let ftype = FileType::parse(&r.ftype)?;
        Some(Rec {
            format: format_for(&r.path, ftype),
            file: r.file,
            ftype,
            path: r.path,
            path_key: r.path_key,
            blob: r.blob,
            deleted: r.deleted,
            rev: r.rev,
            last_hash: r.last_hash,
            mtime_ms: r.mtime_ms,
            size: r.size as u64,
            synced_blob: r.synced_blob,
            blob_pending: r.blob_pending,
        })
    }
}

struct DocState {
    doc: Doc,
    acked: Vec<u8>,
    ver: u64,
    dirty: bool,
    seq: i64,
    broken: bool,
    has_cursor: bool,
    snap_upto: i64,
    snap_at: Option<Instant>,
    last_used: Instant,
}

struct Tag {
    hash: String,
    until: Instant,
}

struct Parked {
    file: String,
    hash: Option<String>,
    at: Instant,
}

pub enum BlobDone {
    Uploaded {
        file: String,
        blob: String,
        plain: String,
        stat: Option<Stat>,
    },
    UploadFailed {
        file: String,
        err: String,
    },
    Downloaded {
        file: String,
        blob: String,
        plain: String,
        tmp: PathBuf,
        expect_local: Option<String>,
    },
    DownloadFailed {
        file: String,
        err: String,
    },
}

struct DlFail {
    blob: String,
    n: usize,
    next: Instant,
}

const BLOB_RETRY: [u64; 4] = [5, 30, 120, 300];

enum OldCopy {
    Ask { file: String },
    Moved { file: String, to: String },
}

const MASS_DELETE_COUNT: usize = 20;
const MASS_DELETE_MIN_PERCENT: usize = 5;
const SAFETY_SCAN: Duration = Duration::from_secs(30);
const NEW_DOC_DELAY: Duration = Duration::from_millis(1500);
const TAG_TTL: Duration = Duration::from_secs(5);
const COLLISION_WAIT: Duration = Duration::from_secs(30);

enum Same {
    Equal,
    Different,
    Undecided,
}
const RENAME_WINDOW: Duration = Duration::from_millis(1500);
const BLOB_BUDGET_KB: usize = 256 * 1024;

pub fn confirm(msg: &str, interactive: bool) -> bool {
    if !interactive {
        return false;
    }
    use std::io::Write;
    eprint!("{msg} [y/N] ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    matches!(line.trim().to_lowercase().as_str(), "y" | "yes")
}

pub struct Engine {
    cfg: EngineCfg,
    root: Root,
    store: Store,
    client_id: u64,
    files: HashMap<String, Rec>,
    by_key: HashMap<String, String>,
    docs: HashMap<String, DocState>,
    conn: Option<Arc<Conn>>,
    index_rev: i64,
    ready: bool,
    synced_once: bool,
    ever_connected: bool,
    first_run: bool,
    enrolled_ms: Option<i64>,
    pending_idx: HashSet<String>,
    tags: HashMap<String, Tag>,
    sched: HashMap<String, Instant>,
    parked: Vec<Parked>,
    blob_inflight: HashSet<String>,
    collision_hold: HashSet<String>,
    kept_after_delete: HashSet<String>,
    invalid: HashSet<String>,
    collision_since: HashMap<String, Instant>,
    blob_tx: mpsc::UnboundedSender<BlobDone>,
    blob_rx: Option<mpsc::UnboundedReceiver<BlobDone>>,
    blob_budget: Arc<Semaphore>,
    blob_slots: Arc<Semaphore>,
    action_done: bool,
    audit_q: Vec<(String, String)>,
    retry_at: Instant,
    dl_fails: HashMap<String, DlFail>,
    last_scan_ver: u64,
    next_scan: Instant,
}

impl Engine {
    pub fn new(cfg: EngineCfg) -> Result<Engine> {
        let root = Root::open(&cfg.root)
            .with_context(|| format!("cannot open folder {}", cfg.root.display()))?;
        let store = Store::open(&cfg.state_db)?;
        let client_id = match store
            .meta_get("client_id")?
            .and_then(|v| v.parse::<u64>().ok())
        {
            Some(c) => c,
            None => {
                let c = (rand::random::<u32>() as u64).max(1);
                store.meta_set("client_id", &c.to_string())?;
                c
            }
        };
        let first_run = store.meta_get("initialized")?.is_none();
        if first_run && store.meta_get("enrolled_ms")?.is_none() {
            store.meta_set("enrolled_ms", &now_ms().to_string())?;
        }
        let enrolled_ms = store
            .meta_get("enrolled_ms")?
            .and_then(|v| v.parse::<i64>().ok());
        let mut files = HashMap::new();
        let mut by_key = HashMap::new();
        let mut pending_idx = HashSet::new();
        for r in store.files()? {
            if let Some(rec) = Rec::from_row(r) {
                if !rec.deleted {
                    by_key.insert(rec.path_key.clone(), rec.file.clone());
                }
                files.insert(rec.file.clone(), rec);
            }
        }
        for f in store.pending("index_put")? {
            pending_idx.insert(f);
        }
        let index_rev = store.meta_int("index_rev")?;
        let (blob_tx, blob_rx) = mpsc::unbounded_channel();
        let slots = cfg.max_parallel.max(1);
        Ok(Engine {
            root,
            store,
            client_id,
            files,
            by_key,
            docs: HashMap::new(),
            conn: None,
            index_rev,
            ready: !first_run,
            synced_once: false,
            ever_connected: false,
            first_run,
            enrolled_ms,
            pending_idx,
            tags: HashMap::new(),
            sched: HashMap::new(),
            parked: Vec::new(),
            blob_inflight: HashSet::new(),
            collision_hold: HashSet::new(),
            kept_after_delete: HashSet::new(),
            invalid: HashSet::new(),
            collision_since: HashMap::new(),
            blob_tx,
            blob_rx: Some(blob_rx),
            blob_budget: Arc::new(Semaphore::new(BLOB_BUDGET_KB)),
            blob_slots: Arc::new(Semaphore::new(slots)),
            action_done: false,
            audit_q: Vec::new(),
            retry_at: Instant::now(),
            dl_fails: HashMap::new(),
            last_scan_ver: 0,
            next_scan: Instant::now() + SAFETY_SCAN,
            cfg,
        })
    }

    // ---------- main loop ----------

    pub async fn run(
        mut self,
        mut fs_rx: mpsc::UnboundedReceiver<FsEvent>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<()> {
        if !self.cfg.root.is_dir() {
            return fatal(
                1,
                format!("folder {} does not exist", self.cfg.root.display()),
            );
        }
        let (net_tx, mut net_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = watch::channel(false);
        let conn_task = tokio::spawn(run_connection(
            self.cfg.base_url.clone(),
            self.cfg.auth.clone(),
            net_tx,
            stop_rx,
        ));
        let mut blob_rx = self.blob_rx.take().expect("blob rx");
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        self.set_state("offline");
        if self.ready
            && let Err(e) = self.scan_inner(true).await
        {
            if e.downcast_ref::<Fatal>().is_some() {
                return Err(e);
            }
            tracing::warn!("startup scan failed: {e:#}");
        }
        let result: Result<()> = loop {
            let step: Result<()> = tokio::select! {
                Some(ev) = net_rx.recv() => self.on_net(ev).await,
                Some(ev) = fs_rx.recv() => self.on_fs(ev).await,
                Some(done) = blob_rx.recv() => self.on_blob_done(done).await,
                _ = tick.tick() => self.on_tick().await,
                _ = shutdown.changed() => {
                    self.shutdown_flush().await;
                    break Ok(());
                }
            };
            if let Err(e) = step {
                if e.downcast_ref::<Fatal>().is_some() {
                    break Err(e);
                }
                tracing::warn!("{e:#}");
                self.audit_error(format!("{e:#}"));
            }
            self.flush_audit().await;
            if self.cfg.once && self.is_idle() {
                self.flush_audit().await;
                break Ok(());
            }
        };
        let _ = stop_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), conn_task).await;
        self.set_state("stopped");
        result
    }

    fn set_state(&self, s: &str) {
        let _ = self.store.meta_set("conn_state", s);
    }

    fn is_idle(&self) -> bool {
        self.synced_once
            && self.conn.is_some()
            && self.sched.is_empty()
            && self.parked.is_empty()
            && self.blob_inflight.is_empty()
            && self.pending_idx.is_empty()
            && self
                .store
                .pending("blob_up")
                .map(|p| p.is_empty())
                .unwrap_or(false)
            && self.store.dirty_docs().is_ok_and(|ids| {
                ids.iter()
                    .all(|id| self.files.get(id).is_some_and(|r| r.rev == 0))
            })
            && (self.cfg.action.is_none() || self.action_done)
    }

    async fn on_net(&mut self, ev: Event) -> Result<()> {
        match ev {
            Event::Connected(conn, server_rev, epoch) => {
                tracing::info!("connected");
                self.ever_connected = true;
                self.conn = Some(conn);
                self.set_state("connected");
                self.flush_audit().await;
                match self.resync(server_rev, &epoch).await {
                    Ok(()) => {
                        self.synced_once = true;
                        let _ = self.store.meta_set("last_sync_ms", &now_ms().to_string());
                        tracing::info!("initial sync done");
                    }
                    Err(e) if e.downcast_ref::<Fatal>().is_some() => return Err(e),
                    Err(e) => {
                        tracing::warn!("sync failed: {e:#}");
                        self.audit_error(format!("sync failed: {e:#}"));
                    }
                }
            }
            Event::Disconnected => {
                tracing::info!("disconnected");
                self.conn = None;
                self.set_state("offline");
            }
            Event::ConnectFailed(msg) => {
                if self.cfg.once && !self.ever_connected {
                    return fatal(4, format!("server unreachable: {msg}"));
                }
                tracing::warn!("cannot connect: {msg}");
            }
            Event::Server(m) => self.on_server(m).await?,
        }
        Ok(())
    }

    async fn on_server(&mut self, m: ServerMsg) -> Result<()> {
        match m {
            ServerMsg::Update { doc, seq, data } => self.on_update(&doc, seq, &data).await?,
            ServerMsg::Snapshot { doc, upto, data } => {
                if self.files.contains_key(&doc) {
                    let ok = match self.apply_remote_bytes(&doc, Kind::Snapshot, &data) {
                        Ok(()) => true,
                        Err(e) => {
                            tracing::warn!("{e:#}");
                            false
                        }
                    };
                    if let Some(st) = self.docs.get_mut(&doc) {
                        if ok {
                            st.broken = false;
                            st.seq = st.seq.max(upto);
                            st.has_cursor = true;
                            st.snap_upto = upto;
                        } else {
                            st.broken = true;
                        }
                    }
                    self.persist_doc(&doc)?;
                    self.sched_reconcile(&doc, Duration::from_millis(60));
                }
            }
            ServerMsg::IndexEntry { entry } => {
                let new_doc = self.apply_entry(&entry).await?;
                if let Some(r) = entry.rev {
                    self.set_index_rev(r)?;
                }
                if let Some(id) = new_doc {
                    self.pull_one(&id).await?;
                    self.reconcile(&id).await?;
                }
            }
            ServerMsg::Error { message, .. } => {
                tracing::warn!("server error: {message}");
                self.audit_error(format!("server: {message}"));
            }
            _ => {}
        }
        Ok(())
    }

    // ---------- helpers ----------

    fn reset_index_rev(&mut self) -> Result<()> {
        self.index_rev = 0;
        self.store.meta_set("index_rev", "0")?;
        self.store.reset_file_revs()?;
        let tombstones: Vec<String> = self
            .files
            .values_mut()
            .filter_map(|r| {
                r.rev = 0;
                r.deleted.then(|| r.file.clone())
            })
            .collect();
        for id in tombstones {
            self.mark_index_pending(&id)?;
        }
        Ok(())
    }

    /// Queues the live files that the server index does not have (rev 0, nothing
    /// queued yet), the same way a new local file is queued.
    async fn queue_unknown_files(&mut self) -> Result<()> {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|r| {
                !r.deleted && r.rev == 0 && !r.blob_pending && !self.pending_idx.contains(&r.file)
            })
            .map(|r| r.file.clone())
            .collect();
        for id in ids {
            let rec = self.files[&id].clone();
            if self.root.stat(&rec.path).is_none() {
                continue;
            }
            if !rec.ftype.is_doc() {
                self.upload_blob_now(&id).await?;
                continue;
            }
            self.load_doc(&id)?;
            let st = self.docs.get_mut(&id).unwrap();
            if st.has_cursor {
                st.acked = empty_sv();
                st.dirty = true;
                self.persist_doc(&id)?;
            }
            self.mark_index_pending(&id)?;
        }
        Ok(())
    }

    fn set_index_rev(&mut self, rev: i64) -> Result<()> {
        if rev > self.index_rev {
            self.index_rev = rev;
            self.store.meta_set("index_rev", &rev.to_string())?;
        }
        Ok(())
    }

    fn path_key(&self, path: &str) -> String {
        self.cfg.codec.path_key(path)
    }

    fn rec_by_path(&self, path: &str) -> Option<&Rec> {
        let id = self.by_key.get(&self.path_key(path))?;
        self.files.get(id)
    }

    fn id_by_path(&self, path: &str) -> Option<String> {
        self.rec_by_path(path)
            .filter(|r| !r.deleted)
            .map(|r| r.file.clone())
    }

    fn persist_rec(&self, id: &str) -> Result<()> {
        if let Some(r) = self.files.get(id) {
            self.store.put_file(&r.row())?;
        }
        Ok(())
    }

    fn sched_reconcile(&mut self, id: &str, after: Duration) {
        let at = Instant::now() + after;
        let e = self.sched.entry(id.to_string()).or_insert(at);
        if at < *e {
            *e = at;
        }
    }

    fn tag(&mut self, path: &str, hash: &str) {
        self.tags.insert(
            path.to_string(),
            Tag {
                hash: hash.to_string(),
                until: Instant::now() + TAG_TTL,
            },
        );
    }

    fn all_known_live(&self) -> usize {
        self.files.values().filter(|r| !r.deleted).count()
    }

    fn mass_guard(&self, count: usize, what: &str) -> Result<()> {
        let total = self.all_known_live().max(1);
        if count > MASS_DELETE_COUNT || (count > MASS_DELETE_MIN_PERCENT && count * 4 > total) {
            if self.cfg.allow_mass_delete {
                tracing::warn!(
                    "mass delete of {count} files ({what}) allowed by --allow-mass-delete"
                );
                return Ok(());
            }
            let msg = format!("{what}: {count} of {total} files would be deleted");
            if confirm(&format!("{msg}. Continue?"), self.cfg.interactive) {
                return Ok(());
            }
            return fatal(
                1,
                format!("{msg}. Stopped. Use --allow-mass-delete to allow it."),
            );
        }
        Ok(())
    }

    // ---------- documents ----------

    fn load_doc(&mut self, id: &str) -> Result<()> {
        if let Some(st) = self.docs.get_mut(id) {
            st.last_used = Instant::now();
            return Ok(());
        }
        let doc = new_doc_for_client(self.client_id);
        let row = self.store.doc(id)?;
        let mut st = DocState {
            doc,
            acked: empty_sv(),
            ver: 0,
            dirty: false,
            seq: 0,
            broken: false,
            has_cursor: false,
            snap_upto: 0,
            snap_at: None,
            last_used: Instant::now(),
        };
        if let Some(r) = row {
            if !r.state.is_empty() {
                apply_update(&st.doc, &r.state, REMOTE)
                    .map_err(|e| anyhow!("corrupt doc state: {e}"))?;
            }
            st.acked = if r.acked.is_empty() {
                empty_sv()
            } else {
                r.acked
            };
            st.seq = r.seq;
            st.has_cursor = r.has_cursor;
            st.snap_upto = r.snap_upto;
            st.dirty = r.dirty;
        }
        self.docs.insert(id.to_string(), st);
        Ok(())
    }

    fn persist_doc(&self, id: &str) -> Result<()> {
        if let Some(st) = self.docs.get(id) {
            self.store.put_doc(
                id,
                &DocRow {
                    state: encode_full(&st.doc),
                    seq: st.seq,
                    acked: st.acked.clone(),
                    snap_upto: st.snap_upto,
                    dirty: st.dirty,
                    has_cursor: st.has_cursor,
                },
            )?;
        }
        Ok(())
    }

    fn apply_remote_bytes(&mut self, id: &str, kind: Kind, data_b64: &str) -> Result<()> {
        self.load_doc(id)?;
        let raw = b64d(data_b64)?;
        let bytes = self
            .cfg
            .codec
            .open(kind, id, &raw)
            .map_err(|e| anyhow!("cannot decrypt {id}: {e}"))?;
        let own = self.client_id;
        let st = self.docs.get_mut(id).unwrap();
        apply_update(&st.doc, &bytes, REMOTE).map_err(|e| anyhow!("bad update for {id}: {e}"))?;
        let clients = update_clients(&bytes);
        st.acked = sv_advance_for(&st.acked, &st.doc, &clients, own);
        Ok(())
    }

    fn can_push(&self, id: &str) -> bool {
        self.conn.is_some()
            && self.files.get(id).is_some_and(|r| r.rev > 0 && !r.deleted)
            && !self.pending_idx.contains(id)
    }

    async fn push_diff(&mut self, id: &str) -> Result<()> {
        if !self.can_push(id) {
            return Ok(());
        }
        self.load_doc(id)?;
        let (data, covered, ver) = {
            let st = self.docs.get(id).unwrap();
            if !st.dirty {
                return Ok(());
            }
            (encode_diff(&st.doc, &st.acked), doc_sv(&st.doc), st.ver)
        };
        let sealed = b64e(&self.cfg.codec.seal(Kind::Update, id, &data));
        tracing::debug!(bytes = data.len(), "push update");
        let conn = self.conn.clone().unwrap();
        let r = conn
            .request(|rid| ClientMsg::Push {
                id: rid,
                doc: id.to_string(),
                data: sealed,
            })
            .await?;
        match r {
            ServerMsg::Ack { seq, .. } => {
                let st = self.docs.get_mut(id).unwrap();
                st.acked = sv_merge(&st.acked, &covered);
                if st.ver == ver {
                    st.dirty = false;
                }
                if let Some(seq) = seq
                    && seq == st.seq + 1
                {
                    st.seq = seq;
                }
                self.persist_doc(id)?;
                self.maybe_compact(id).await;
                Ok(())
            }
            ServerMsg::Error { message, .. } => bail!("push failed: {message}"),
            other => bail!("unexpected reply to push: {other:?}"),
        }
    }

    fn mark_dirty(&mut self, id: &str) {
        if let Some(st) = self.docs.get_mut(id) {
            st.ver += 1;
            st.dirty = true;
        }
    }

    async fn on_update(&mut self, doc: &str, seq: i64, data: &str) -> Result<()> {
        if !self.files.contains_key(doc) {
            return Ok(());
        }
        self.load_doc(doc)?;
        if let Err(e) = self.apply_remote_bytes(doc, Kind::Update, data) {
            tracing::warn!("{e:#}");
            self.docs.get_mut(doc).unwrap().broken = true;
            return Ok(());
        }
        let gap = {
            let st = self.docs.get_mut(doc).unwrap();
            if seq == st.seq + 1 {
                st.seq = seq;
                st.has_cursor = true;
                false
            } else {
                seq > st.seq + 1
            }
        };
        self.persist_doc(doc)?;
        if gap {
            self.pull_one(doc).await?;
        }
        self.sched_reconcile(doc, Duration::from_millis(60));
        self.maybe_compact(doc).await;
        Ok(())
    }

    async fn pull_one(&mut self, id: &str) -> Result<()> {
        let Some(conn) = self.conn.clone() else {
            return Ok(());
        };
        self.load_doc(id)?;
        let after = self.docs[id].seq;
        let r = conn.pull(id, after).await?;
        self.apply_pull(id, r)
    }

    fn apply_pull(&mut self, id: &str, r: crate::transport::PullResult) -> Result<()> {
        if !self.files.contains_key(id) {
            return Ok(());
        }
        self.load_doc(id)?;
        let mut changed = false;
        if let Some((upto, data)) = &r.snapshot {
            match self.apply_remote_bytes(id, Kind::Snapshot, data) {
                Ok(()) => {
                    changed = true;
                    let st = self.docs.get_mut(id).unwrap();
                    st.broken = false;
                    st.snap_upto = *upto;
                    st.snap_at = Some(Instant::now());
                }
                Err(e) => {
                    tracing::warn!("{e:#}");
                    self.docs.get_mut(id).unwrap().broken = true;
                }
            }
        }
        let mut ups = r.updates;
        ups.sort_by_key(|u| u.0);
        for (_, data) in &ups {
            match self.apply_remote_bytes(id, Kind::Update, data) {
                Ok(()) => changed = true,
                Err(e) => {
                    tracing::warn!("{e:#}");
                    self.docs.get_mut(id).unwrap().broken = true;
                }
            }
        }
        let st = self.docs.get_mut(id).unwrap();
        if r.synced_seq < st.seq {
            st.acked = empty_sv();
            st.dirty = true;
            st.ver += 1;
        }
        if !st.broken {
            st.seq = r.synced_seq;
        }
        st.has_cursor = true;
        self.persist_doc(id)?;
        let rec = &self.files[id];
        if !rec.deleted {
            if r.synced_seq == 0 && rec.last_hash.is_none() {
                self.sched_reconcile(id, NEW_DOC_DELAY);
            } else if changed || rec.last_hash.is_none() {
                self.sched_reconcile(id, Duration::ZERO);
            }
        }
        Ok(())
    }

    async fn maybe_compact(&mut self, id: &str) {
        let Some(conn) = self.conn.clone() else {
            return;
        };
        let Some(st) = self.docs.get(id) else { return };
        if !st.has_cursor || st.dirty || st.broken {
            return;
        }
        let since = st.seq - st.snap_upto;
        let aged = since >= 10
            && st
                .snap_at
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(600));
        if since < self.cfg.compact_after && !aged {
            return;
        }
        let upto = st.seq;
        let data = b64e(
            &self
                .cfg
                .codec
                .seal(Kind::Snapshot, id, &encode_full(&st.doc)),
        );
        match conn
            .request(|rid| ClientMsg::Snapshot {
                id: rid,
                doc: id.to_string(),
                upto,
                data,
            })
            .await
        {
            Ok(ServerMsg::Ack { .. }) => {
                if let Some(st) = self.docs.get_mut(id) {
                    st.snap_upto = upto;
                    st.snap_at = Some(Instant::now());
                }
                let _ = self.persist_doc(id);
                tracing::debug!(upto, "snapshot sent");
                let path = self.files.get(id).map(|r| r.path.clone());
                self.audit(
                    "compact",
                    Fields {
                        path,
                        doc: Some(id.to_string()),
                        upto: Some(upto),
                        ..Fields::default()
                    },
                );
            }
            Ok(other) => tracing::debug!("snapshot not accepted: {other:?}"),
            Err(e) => tracing::debug!("snapshot failed: {e:#}"),
        }
    }

    // ---------- resync ----------

    async fn resync(&mut self, server_rev: i64, epoch: &str) -> Result<()> {
        let conn = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let stored_epoch = self.store.meta_get("epoch")?;
        let epoch_changed = stored_epoch.as_deref().is_some_and(|e| e != epoch);
        if epoch_changed || server_rev < self.index_rev {
            tracing::warn!(
                server_rev,
                local = self.index_rev,
                epoch_changed,
                "server index is older than this device or has a new epoch: pulling the whole index again"
            );
            self.reset_index_rev()?;
        }
        if stored_epoch.as_deref() != Some(epoch) {
            self.store.meta_set("epoch", epoch)?;
        }
        let (rev, entries) = conn.index_pull(self.index_rev).await?;
        self.guard_remote_deletes(&entries)?;
        if self.first_run {
            self.first_run_check(&entries).await?;
        }
        let mut new_docs = Vec::new();
        for e in &entries {
            match self.apply_entry(e).await {
                Ok(Some(id)) => new_docs.push(id),
                Ok(None) => {}
                Err(err) if err.downcast_ref::<Fatal>().is_some() => return Err(err),
                Err(err) => tracing::warn!("index entry failed: {err:#}"),
            }
        }
        self.set_index_rev(rev)?;
        self.ready = true;
        if self.first_run {
            self.store.meta_set("initialized", "1")?;
            self.first_run = false;
        }
        self.root_guard()?;
        let unpushed = self.pending_idx.len() + self.store.dirty_docs()?.len();
        if unpushed > 0 {
            self.audit(
                "resync",
                Fields {
                    message: Some(format!("{unpushed} unpushed files after reconnect")),
                    ..Fields::default()
                },
            );
        }
        self.queue_unknown_files().await?;
        self.send_pending_index().await?;
        self.flush_blob_uploads().await?;
        self.scan_inner(true).await?;
        let dirty: Vec<String> = self.store.dirty_docs()?;
        for id in dirty {
            if self.files.get(&id).is_some_and(|r| !r.deleted)
                && let Err(e) = self.push_diff(&id).await
            {
                tracing::warn!("push failed: {e:#}");
                self.audit_error(format!("push failed: {e:#}"));
            }
        }
        self.pull_all().await?;
        self.retry_blob_downloads().await;
        if !self.action_done
            && let Some(a) = self.cfg.action.clone()
        {
            self.run_action(a).await?;
            self.action_done = true;
        }
        Ok(())
    }

    fn root_guard(&self) -> Result<()> {
        if !self.root.path.is_dir() {
            return fatal(1, "folder is missing. Is the drive mounted?");
        }
        let known = self
            .files
            .values()
            .filter(|r| !r.deleted && r.last_hash.is_some())
            .count();
        if known > 0 && self.root.list().is_empty() && !self.cfg.allow_mass_delete {
            return fatal(
                1,
                format!(
                    "folder is empty but {known} files are known. Refusing to continue. Use --allow-mass-delete if this is intended."
                ),
            );
        }
        Ok(())
    }

    async fn pull_all(&mut self) -> Result<()> {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|r| !r.deleted && r.ftype.is_doc())
            .map(|r| r.file.clone())
            .collect();
        for batch in ids.chunks(24) {
            let Some(conn) = self.conn.clone() else {
                bail!("offline")
            };
            let mut cursors = Vec::new();
            for id in batch {
                self.load_doc(id)?;
                cursors.push(self.docs[id].seq);
            }
            let futs = batch.iter().zip(cursors).map(|(id, after)| {
                let c = conn.clone();
                let id = id.clone();
                async move { (id.clone(), c.pull(&id, after).await) }
            });
            for (id, res) in futures_util::future::join_all(futs).await {
                match res {
                    Ok(r) => self.apply_pull(&id, r)?,
                    Err(e) => bail!("pull failed: {e:#}"),
                }
            }
            let ready: Vec<String> = self
                .sched
                .iter()
                .filter(|(_, t)| **t <= Instant::now())
                .map(|(k, _)| k.clone())
                .collect();
            for id in ready {
                self.sched.remove(&id);
                if let Err(e) = self.reconcile(&id).await {
                    tracing::warn!("reconcile failed: {e:#}");
                }
            }
        }
        Ok(())
    }

    fn guard_remote_deletes(&self, entries: &[Entry]) -> Result<()> {
        let n = entries
            .iter()
            .filter(|e| {
                e.deleted
                    && self
                        .files
                        .get(&e.file)
                        .is_some_and(|r| !r.deleted && r.last_hash.is_some())
            })
            .count();
        if n > 0 {
            self.mass_guard(n, "remote deletes")?;
        }
        Ok(())
    }

    async fn first_run_check(&mut self, entries: &[Entry]) -> Result<()> {
        let local: Vec<String> = self
            .root
            .list()
            .into_iter()
            .filter(|p| classify(p).is_some())
            .collect();
        if local.is_empty() {
            return Ok(());
        }
        let mut remote: HashMap<String, String> = HashMap::new();
        for e in entries.iter().filter(|e| !e.deleted) {
            if let Ok(p) = self.decode_meta(e) {
                remote.insert(fold_path(&p), p);
            }
        }
        let local_keys: HashSet<String> = local.iter().map(|p| fold_path(p)).collect();
        let mut temp = Vec::new();
        for e in entries {
            let (Ok(path), Some(ftype)) = (self.decode_meta(e), FileType::parse(&e.kind)) else {
                continue;
            };
            if self.files.contains_key(&e.file)
                || !e.deleted && (self.root.resolve(&path).is_err() || classify(&path).is_none())
            {
                continue;
            }
            temp.push(e.file.clone());
            self.files.insert(
                e.file.clone(),
                Rec {
                    file: e.file.clone(),
                    ftype,
                    format: format_for(&path, ftype),
                    path,
                    path_key: e.path_key.clone(),
                    blob: e.blob.clone(),
                    deleted: e.deleted,
                    rev: 0,
                    last_hash: None,
                    mtime_ms: 0,
                    size: 0,
                    synced_blob: None,
                    blob_pending: false,
                },
            );
        }
        let (mut upload, mut old, mut ask, mut different) = (0, 0, 0, 0);
        for p in local.iter().filter(|p| !remote.contains_key(&fold_path(p))) {
            let c = classify(p).unwrap();
            let found = self.old_copy(p, &c).await;
            let key = self.path_key(p);
            if matches!(found, Ok(Some(OldCopy::Moved { .. }))) {
                old += 1;
            } else if matches!(found, Ok(Some(OldCopy::Ask { .. }))) {
                ask += 1;
            } else if self.files.values().any(|r| r.deleted && r.path_key == key) {
                different += 1;
            } else {
                upload += 1;
            }
        }
        for id in temp {
            self.files.remove(&id);
            self.sched.remove(&id);
        }
        let both = local
            .iter()
            .filter(|p| remote.contains_key(&fold_path(p)))
            .count();
        let download = remote.keys().filter(|k| !local_keys.contains(*k)).count();
        eprintln!("First sync of a folder that already has files:");
        eprintln!("  to upload:      {upload}");
        eprintln!("  to download:    {download}");
        eprintln!("  same path on both sides: {both}");
        eprintln!("  old copies (moved on the server), removed here: {old}");
        eprintln!("  maybe old copies (deleted on the server), kept until you decide: {ask}");
        eprintln!("  deleted on the server, different here, uploaded as new: {different}");
        eprintln!("Same-path notes are merged. Other same-path files keep both versions.");
        if self.cfg.yes {
            return Ok(());
        }
        if !self.cfg.interactive {
            return fatal(
                1,
                "first sync on a non-empty folder needs confirmation. Run again with --yes.",
            );
        }
        if !confirm("Continue?", true) {
            return fatal(1, "cancelled");
        }
        Ok(())
    }

    // ---------- index ----------

    fn decode_meta(&self, e: &Entry) -> Result<String> {
        let raw = b64d(&e.meta)?;
        let plain = self
            .cfg
            .codec
            .open(Kind::Meta, &e.file, &raw)
            .map_err(|x| anyhow!("{x}"))?;
        let v: serde_json::Value = serde_json::from_slice(&plain)?;
        let p = v
            .get("path")
            .and_then(|p| p.as_str())
            .ok_or_else(|| anyhow!("meta has no path"))?;
        normalize_path(p).map_err(|_| anyhow!("invalid path in meta"))
    }

    fn meta_for(&self, rec: &Rec) -> String {
        let json = serde_json::json!({ "path": rec.path }).to_string();
        b64e(&self.cfg.codec.seal(Kind::Meta, &rec.file, json.as_bytes()))
    }

    /// Returns the id of a doc that is new on this device and needs a pull.
    async fn apply_entry(&mut self, e: &Entry) -> Result<Option<String>> {
        if self.pending_idx.contains(&e.file) {
            return Ok(None);
        }
        let rev = e.rev.unwrap_or(0);
        let old = self.files.get(&e.file).cloned();
        if old.as_ref().is_some_and(|o| rev <= o.rev) {
            return Ok(None);
        }
        let path = match self.decode_meta(e) {
            Ok(p) => p,
            Err(err) => {
                tracing::warn!(file = %e.file, "cannot read index entry: {err:#}");
                return Ok(None);
            }
        };
        if !e.deleted
            && let Err(err) = self.root.resolve(&path)
        {
            tracing::warn!(file = %e.file, "rejected remote path: {err}");
            tracing::debug!(%path, "rejected remote path");
            return Ok(None);
        }
        let Some(ftype) = FileType::parse(&e.kind) else {
            return Ok(None);
        };
        let cls: Option<Classified> = classify(&path);
        if !e.deleted && cls.is_none() {
            tracing::debug!(%path, "remote file is not synced on this device");
            return Ok(None);
        }
        let mut rec = Rec {
            file: e.file.clone(),
            ftype,
            format: format_for(&path, ftype),
            path: path.clone(),
            path_key: e.path_key.clone(),
            blob: e.blob.clone(),
            deleted: e.deleted,
            rev,
            last_hash: old.as_ref().and_then(|o| o.last_hash.clone()),
            mtime_ms: old.as_ref().map_or(0, |o| o.mtime_ms),
            size: old.as_ref().map_or(0, |o| o.size),
            synced_blob: old.as_ref().and_then(|o| o.synced_blob.clone()),
            blob_pending: false,
        };
        if let Some(o) = &old
            && !o.deleted
        {
            if rec.deleted {
                if self.edited_locally(o) {
                    self.kept_after_delete.insert(o.path.clone());
                    if let Some(st) = self.docs.get_mut(&o.file) {
                        st.dirty = false;
                    }
                    if let Some(mut d) = self.store.doc(&o.file)?
                        && d.dirty
                    {
                        d.dirty = false;
                        self.store.put_doc(&o.file, &d)?;
                    }
                } else {
                    self.remove_local(o)?;
                }
                rec.last_hash = None;
                rec.synced_blob = None;
            } else if o.path != rec.path {
                self.rename_local(o, &rec.path)?;
                self.prune_after(&o.path);
            }
            if self.by_key.get(&o.path_key) == Some(&o.file) {
                self.by_key.remove(&o.path_key);
            }
        }
        if rec.deleted {
            self.store.del_conflicts_of(&rec.file)?;
        }
        let holder_id = if rec.deleted {
            None
        } else {
            self.by_key
                .get(&rec.path_key)
                .filter(|h| **h != rec.file)
                .cloned()
        };
        self.files.insert(rec.file.clone(), rec.clone());
        if !rec.deleted {
            self.by_key.insert(rec.path_key.clone(), rec.file.clone());
        }
        self.persist_rec(&rec.file)?;
        if let Some(h) = holder_id
            && self.files.get(&h).is_some_and(|r| !r.deleted)
            && self.pending_idx.contains(&h)
        {
            self.lose_collision(&h, &rec.file).await?;
        }
        if rec.deleted {
            return Ok(None);
        }
        if rec.ftype.is_doc() {
            if old.as_ref().is_none_or(|o| o.deleted) {
                return Ok(Some(rec.file));
            }
        } else {
            self.on_remote_blob(&rec.file).await?;
        }
        Ok(None)
    }

    fn edited_locally(&self, rec: &Rec) -> bool {
        if self.root.stat(&rec.path).is_none() {
            return false;
        }
        if rec.ftype.is_doc() {
            self.docs.get(&rec.file).is_some_and(|d| d.dirty)
                || self
                    .store
                    .dirty_docs()
                    .is_ok_and(|ids| ids.contains(&rec.file))
                || self
                    .root
                    .read(&rec.path)
                    .is_ok_and(|b| Some(sha256_hex(&b)) != rec.last_hash)
        } else {
            rec.blob_pending
                || self
                    .root
                    .resolve(&rec.path)
                    .ok()
                    .and_then(|abs| sha256_file(&abs).ok())
                    .is_some_and(|h| Some(h) != rec.last_hash)
        }
    }

    fn remove_local(&mut self, rec: &Rec) -> Result<()> {
        if let Err(e) = self.root.remove_file(&rec.path) {
            tracing::warn!("cannot remove file: {e}");
            tracing::debug!(path = %rec.path, "remove failed");
        }
        self.prune_after(&rec.path);
        self.tags.remove(&rec.path);
        Ok(())
    }

    fn prune_after(&mut self, path: &str) {
        let removed = self.root.prune_dirs(path, &|_| true);
        for d in removed {
            let _ = self.store.del_dir(&d);
        }
    }

    fn rename_local(&mut self, rec: &Rec, to: &str) -> Result<()> {
        if self.root.stat(&rec.path).is_some() {
            match self.root.rename(&rec.path, to) {
                Ok(created) => {
                    for d in created {
                        let _ = self.store.add_dir(&d);
                    }
                }
                Err(e) => tracing::warn!("cannot rename file: {e}"),
            }
        }
        Ok(())
    }

    fn metadata_entry(&self, rec: &Rec) -> Entry {
        Entry {
            file: rec.file.clone(),
            kind: rec.ftype.as_str().to_string(),
            path_key: rec.path_key.clone(),
            meta: self.meta_for(rec),
            blob: rec.blob.clone(),
            deleted: rec.deleted,
            rev: None,
        }
    }

    fn mark_index_pending(&mut self, id: &str) -> Result<()> {
        self.persist_rec(id)?;
        self.store.add_pending("index_put", id)?;
        self.pending_idx.insert(id.to_string());
        Ok(())
    }

    async fn put_index(&mut self, id: &str) -> Result<()> {
        self.mark_index_pending(id)?;
        if self.conn.is_some() {
            Box::pin(self.send_index_put(id)).await?;
        }
        Ok(())
    }

    async fn send_index_put(&mut self, id: &str) -> Result<()> {
        let Some(conn) = self.conn.clone() else {
            return Ok(());
        };
        let Some(rec) = self.files.get(id).cloned() else {
            self.pending_idx.remove(id);
            self.store.del_pending("index_put", id)?;
            return Ok(());
        };
        let entry = self.metadata_entry(&rec);
        tracing::debug!(deleted = rec.deleted, "push index entry");
        match conn
            .request(|rid| ClientMsg::IndexPut { id: rid, entry })
            .await?
        {
            ServerMsg::Reject { file, .. } => self.lose_collision(id, &file).await,
            ServerMsg::Ack { rev, .. } => {
                let rev = rev.unwrap_or(0);
                if let Some(r) = self.files.get_mut(id) {
                    r.rev = r.rev.max(rev);
                }
                self.persist_rec(id)?;
                self.set_index_rev(rev)?;
                self.pending_idx.remove(id);
                self.store.del_pending("index_put", id)?;
                if self
                    .files
                    .get(id)
                    .is_some_and(|r| !r.deleted && r.ftype.is_doc())
                {
                    self.push_diff(id).await?;
                }
                Ok(())
            }
            ServerMsg::Error { message, .. } => bail!("index put failed: {message}"),
            other => bail!("unexpected reply to index_put: {other:?}"),
        }
    }

    async fn send_pending_index(&mut self) -> Result<()> {
        for id in self.store.pending("index_put")? {
            if let Err(e) = self.send_index_put(&id).await {
                if e.downcast_ref::<Fatal>().is_some() {
                    return Err(e);
                }
                tracing::warn!("{e:#}");
            }
        }
        Ok(())
    }

    // ---------- audit ----------

    /// Queues an encrypted event for the shared audit log. A failure never blocks sync.
    fn audit(&mut self, kind: &str, mut f: Fields) {
        f.app = Some(env!("CARGO_PKG_VERSION").to_string());
        self.audit_q
            .push((kind.to_string(), audit::seal(&self.cfg.codec, f)));
        if self.audit_q.len() > audit::QUEUE_LIMIT {
            let extra = self.audit_q.len() - audit::QUEUE_LIMIT;
            self.audit_q.drain(..extra);
        }
    }

    fn audit_error(&mut self, message: String) {
        self.audit(
            "error",
            Fields {
                message: Some(message),
                ..Fields::default()
            },
        );
    }

    async fn flush_audit(&mut self) {
        let Some(conn) = self.conn.clone() else {
            return;
        };
        while let Some((kind, payload)) = self.audit_q.first().cloned() {
            let r = conn
                .request(|id| ClientMsg::AuditPut { id, kind, payload })
                .await;
            if r.is_err() {
                return;
            }
            self.audit_q.remove(0);
        }
    }

    // ---------- conflicts ----------

    fn unique_path(&self, path: &str) -> String {
        let dir = dir_of(path);
        let base = base_of(path);
        let ext = ext_of(base);
        let stem = if ext.is_empty() {
            base
        } else {
            &base[..base.len() - ext.len() - 1]
        };
        let mut n = 1;
        loop {
            let extra = if n > 1 {
                format!(" {n}")
            } else {
                String::new()
            };
            let name = format!(
                "{stem} (conflict {}{extra}){}",
                self.cfg.device_name,
                if ext.is_empty() {
                    String::new()
                } else {
                    format!(".{}", &base[base.len() - ext.len()..])
                }
            );
            let cand = if dir.is_empty() {
                name
            } else {
                format!("{dir}/{name}")
            };
            if !self.by_key.contains_key(&self.path_key(&cand)) {
                return cand;
            }
            n += 1;
        }
    }

    async fn lose_collision(&mut self, id: &str, other: &str) -> Result<()> {
        let Some(cur) = self.files.get(id).cloned() else {
            return Ok(());
        };
        let adopt = match cur.ftype {
            FileType::Data | FileType::Config => true,
            FileType::Blob => cur.rev == 0,
            FileType::Note | FileType::Canvas => match self.same_content(&cur, other).await? {
                Same::Equal => true,
                Same::Different => false,
                Same::Undecided => {
                    let since = *self
                        .collision_since
                        .entry(id.to_string())
                        .or_insert_with(Instant::now);
                    if since.elapsed() < COLLISION_WAIT {
                        self.collision_hold.insert(other.to_string());
                        return Ok(());
                    }
                    false
                }
            },
        };
        self.collision_since.remove(id);
        self.collision_hold.remove(other);
        if adopt {
            return self.adopt(id, other).await;
        }
        let new_path = self.unique_path(&cur.path);
        tracing::info!("path conflict: keeping both files");
        tracing::debug!(from = %cur.path, to = %new_path, "conflict rename");
        self.audit(
            "conflict",
            Fields {
                path: Some(new_path.clone()),
                doc: Some(cur.file.clone()),
                other: Some(other.to_string()),
                message: Some(format!(
                    "same path as another file, renamed from {}",
                    cur.path
                )),
                ..Fields::default()
            },
        );
        self.move_rec(id, &new_path).await?;
        if cur.ftype != FileType::Blob {
            self.store.add_conflict(id, other, &cur.path)?;
        }
        if self.files.get(other).is_some_and(|r| !r.deleted) {
            if self.files[other].ftype.is_doc() {
                self.pull_one(other).await?;
                self.sched_reconcile(other, Duration::ZERO);
            } else {
                self.on_remote_blob(other).await?;
            }
        }
        Ok(())
    }

    /// Moves a file on disk and in the index to `new_path`.
    async fn move_rec(&mut self, id: &str, new_path: &str) -> Result<()> {
        let Some(cur) = self.files.get(id).cloned() else {
            return Ok(());
        };
        self.rename_local(&cur, new_path)?;
        if self.by_key.get(&cur.path_key) == Some(&cur.file) {
            self.by_key.remove(&cur.path_key);
        }
        let key = self.path_key(new_path);
        {
            let r = self.files.get_mut(id).unwrap();
            r.path = new_path.to_string();
            r.path_key = key.clone();
            r.format = format_for(new_path, r.ftype);
        }
        self.by_key.insert(key, id.to_string());
        self.put_index(id).await
    }

    /// Compares the local file `cur` with the live file `other`.
    async fn same_content(&mut self, cur: &Rec, other: &str) -> Result<Same> {
        self.learn_file(other).await?;
        let Some(o) = self.files.get(other).cloned() else {
            return Ok(Same::Different);
        };
        if o.deleted || o.ftype != cur.ftype {
            return Ok(Same::Different);
        }
        let Some(disk) = self
            .root
            .read(&cur.path)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
        else {
            return Ok(Same::Different);
        };
        let format = o.format.unwrap_or(Format::Text);
        self.pull_one(other).await?;
        let rendered = render_file(&self.docs[other].doc, format, None);
        if self.docs[other].seq == 0 && rendered.trim().is_empty() && !disk.trim().is_empty() {
            return Ok(Same::Undecided);
        }
        Ok(if content_equal(format, &rendered, &disk) {
            Same::Equal
        } else {
            Same::Different
        })
    }

    /// Makes the index entry of `id` known, from the server if needed.
    async fn learn_file(&mut self, id: &str) -> Result<()> {
        if self.files.contains_key(id) {
            return Ok(());
        }
        if let Some(conn) = self.conn.clone() {
            let (rev, entries) = conn.index_pull(self.index_rev.saturating_sub(1)).await?;
            for e in &entries {
                let _ = Box::pin(self.apply_entry(e)).await;
            }
            self.set_index_rev(rev)?;
        }
        Ok(())
    }

    /// Writes the keys of the shared document that the file on disk lacks into the file on disk.
    fn merge_into_disk(&mut self, o: &Rec) -> Result<()> {
        let Some(format) = o.format else {
            return Ok(());
        };
        let Some(disk) = self
            .root
            .read(&o.path)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
        else {
            return Ok(());
        };
        let remote = render_file(&self.docs[&o.file].doc, format, Some(&disk));
        let Some(merged) = merge_data(format, &remote, &disk) else {
            return Ok(());
        };
        if merged != disk && !content_equal(format, &merged, &disk) {
            self.tag(&o.path, &sha256_hex(merged.as_bytes()));
            self.root.write_atomic(&o.path, merged.as_bytes())?;
        }
        Ok(())
    }

    async fn adopt(&mut self, mine: &str, other: &str) -> Result<()> {
        let Some(m) = self.files.get(mine).cloned() else {
            return Ok(());
        };
        if m.rev > 0 {
            self.tombstone(mine).await?;
        } else {
            self.files.remove(mine);
            self.pending_idx.remove(mine);
            if self.by_key.get(&m.path_key) == Some(&m.file) {
                self.by_key.remove(&m.path_key);
            }
            self.store.delete_file(mine)?;
        }
        self.docs.remove(mine);
        self.blob_inflight.remove(mine);
        self.learn_file(other).await?;
        let Some(o) = self.files.get(other).cloned() else {
            return Ok(());
        };
        if o.deleted {
            return Ok(());
        }
        if o.ftype.is_doc() {
            self.pull_one(other).await?;
            if matches!(m.ftype, FileType::Data | FileType::Config) {
                self.merge_into_disk(&o)?;
            }
            self.reconcile(other).await?;
        } else {
            self.on_remote_blob(other).await?;
        }
        Ok(())
    }

    // ---------- local file events ----------

    async fn on_fs(&mut self, ev: FsEvent) -> Result<()> {
        match ev {
            FsEvent::Changed(p) => self.local_changed(&p).await,
            FsEvent::Removed(p) => {
                if let Some(id) = self.id_by_path(&p) {
                    self.park_delete(&id);
                } else {
                    for id in self.ids_under(&p) {
                        if self.root.stat(&self.files[&id].path).is_none() {
                            self.park_delete(&id);
                        }
                    }
                }
                Ok(())
            }
            FsEvent::Renamed(from, to) => self.local_renamed(&from, &to).await,
            FsEvent::Rescan => self.scan().await,
        }
    }

    /// IDs of the live files inside the folder `dir`.
    fn ids_under(&self, dir: &str) -> Vec<String> {
        let prefix = format!("{dir}/");
        self.files
            .values()
            .filter(|r| !r.deleted && r.path.starts_with(&prefix))
            .map(|r| r.file.clone())
            .collect()
    }

    fn park_delete(&mut self, id: &str) {
        if self.parked.iter().any(|p| p.file == id) {
            return;
        }
        let hash = self.files.get(id).and_then(|r| r.last_hash.clone());
        self.parked.push(Parked {
            file: id.to_string(),
            hash,
            at: Instant::now(),
        });
    }

    async fn local_renamed(&mut self, from: &str, to: &str) -> Result<()> {
        if let Some(id) = self.id_by_path(from) {
            return self.rename_rec(&id, to).await;
        }
        let prefix = format!("{from}/");
        let ids = self.ids_under(from);
        if ids.is_empty() {
            return Box::pin(self.local_changed(to)).await;
        }
        for id in ids {
            let new_path = format!("{to}/{}", &self.files[&id].path[prefix.len()..]);
            self.rename_rec(&id, &new_path).await?;
        }
        Ok(())
    }

    async fn rename_rec(&mut self, id: &str, to: &str) -> Result<()> {
        let Some(rec) = self.files.get(id).cloned() else {
            return Ok(());
        };
        let Some(c) = classify(to) else {
            self.local_deleted(id).await?;
            return Ok(());
        };
        if c.ftype != rec.ftype {
            self.local_deleted(id).await?;
            return Box::pin(self.local_changed(to)).await;
        }
        if rec.path == to {
            return Ok(());
        }
        if self
            .rec_by_path(to)
            .is_some_and(|r| !r.deleted && r.file != id)
        {
            return Box::pin(self.local_changed(to)).await;
        }
        if self.by_key.get(&rec.path_key) == Some(&rec.file) {
            self.by_key.remove(&rec.path_key);
        }
        let key = self.path_key(to);
        {
            let r = self.files.get_mut(id).unwrap();
            r.path = to.to_string();
            r.path_key = key.clone();
            r.format = c.format;
        }
        self.by_key.insert(key, id.to_string());
        self.audit(
            "rename",
            Fields {
                path: Some(to.to_string()),
                doc: Some(id.to_string()),
                message: Some(format!("from {}", rec.path)),
                ..Fields::default()
            },
        );
        self.put_index(id).await?;
        self.sched_reconcile(id, Duration::ZERO);
        Ok(())
    }

    async fn local_changed(&mut self, path: &str) -> Result<()> {
        let Some(stat) = self.root.stat(path) else {
            return Ok(());
        };
        let Some(c) = classify_sized(path, stat.size) else {
            return Ok(());
        };
        if !self.ready || self.root.is_ignored(path, false) {
            return Ok(());
        }
        if let Some(t) = self.tags.get(path)
            && t.until > Instant::now()
            && let Ok(b) = self.root.read(path)
            && sha256_hex(&b) == t.hash
        {
            return Ok(());
        }
        if let Some(id) = self.id_by_path(path) {
            return self.reconcile(&id).await;
        }
        if self.try_rename_from_parked(path, &c).await? {
            return Ok(());
        }
        if let Some(id) = self.vanished_match(path, &c, &stat) {
            return self.rename_rec(&id, path).await;
        }
        self.create_local(path, c, stat).await
    }

    async fn try_rename_from_parked(&mut self, path: &str, c: &Classified) -> Result<bool> {
        if self.parked.is_empty() {
            return Ok(false);
        }
        let Ok(abs) = self.root.resolve(path) else {
            return Ok(false);
        };
        let Ok(h) = sha256_file(&abs) else {
            return Ok(false);
        };
        let idx = self.parked.iter().position(|p| {
            p.hash.as_deref() == Some(h.as_str())
                && self.files.get(&p.file).is_some_and(|r| r.ftype == c.ftype)
        });
        if let Some(i) = idx {
            let p = self.parked.remove(i);
            self.rename_rec(&p.file, path).await?;
            return Ok(true);
        }
        Ok(false)
    }

    /// A tracked file of the same type and size that is gone from disk, with the same content as `path`.
    fn vanished_match(&self, path: &str, c: &Classified, stat: &Stat) -> Option<String> {
        let mut hash: Option<Option<String>> = None;
        for r in self.files.values() {
            if r.deleted
                || r.ftype != c.ftype
                || r.size != stat.size
                || r.path == path
                || r.last_hash.is_none()
            {
                continue;
            }
            if self.root.stat(&r.path).is_some() {
                continue;
            }
            let h = hash.get_or_insert_with(|| {
                self.root
                    .resolve(path)
                    .ok()
                    .and_then(|a| sha256_file(&a).ok())
            });
            if h.as_ref().is_some_and(|h| Some(h) == r.last_hash.as_ref()) {
                return Some(r.file.clone());
            }
        }
        None
    }

    async fn local_deleted(&mut self, id: &str) -> Result<()> {
        let Some(r) = self.files.get(id) else {
            return Ok(());
        };
        if r.deleted {
            return Ok(());
        }
        let path = r.path.clone();
        self.audit(
            "delete",
            Fields {
                path: Some(path),
                doc: Some(id.to_string()),
                message: Some("local".into()),
                ..Fields::default()
            },
        );
        self.tombstone(id).await
    }

    /// Marks the file deleted and sends the delete to the server.
    async fn tombstone(&mut self, id: &str) -> Result<()> {
        let Some(r) = self.files.get_mut(id) else {
            return Ok(());
        };
        r.deleted = true;
        r.last_hash = None;
        r.synced_blob = None;
        let key = r.path_key.clone();
        self.store.del_conflicts_of(id)?;
        if let Some(mut d) = self.store.doc(id)?
            && d.dirty
        {
            d.dirty = false;
            self.store.put_doc(id, &d)?;
        }
        if self.by_key.get(&key) == Some(&id.to_string()) {
            self.by_key.remove(&key);
        }
        self.put_index(id).await
    }

    /// A local file with no live record that is an old copy of a file deleted or moved on the server.
    async fn old_copy(&mut self, path: &str, c: &Classified) -> Result<Option<OldCopy>> {
        let Some(stat) = self.root.stat(path) else {
            return Ok(None);
        };
        if stat.size == 0 {
            return Ok(None);
        }
        let key = self.path_key(path);
        let name = base_of(path);
        let enrolled_ms = self.enrolled_ms;
        let mut cands: Vec<Rec> = self
            .files
            .values()
            .filter(|r| r.ftype == c.ftype)
            .filter(|r| {
                if r.deleted {
                    let since = if r.mtime_ms > 0 {
                        Some(r.mtime_ms)
                    } else {
                        enrolled_ms
                    };
                    since.is_none_or(|t| stat.mtime_ms <= t) && r.path_key == key
                } else {
                    r.path != path
                        && (r.ftype.is_doc() || base_of(&r.path) == name)
                        && self.root.stat(&r.path).is_none()
                }
            })
            .cloned()
            .collect();
        if cands.is_empty() {
            return Ok(None);
        }
        cands.sort_by_key(|r| r.deleted);
        let format = c.format.unwrap_or(Format::Text);
        let (disk, plain) = if c.ftype.is_doc() {
            match String::from_utf8(self.root.read(path)?) {
                Ok(s) => (s, String::new()),
                Err(_) => return Ok(None),
            }
        } else {
            (String::new(), sha256_file(&self.root.resolve(path)?)?)
        };
        for r in cands {
            let same = if c.ftype.is_doc() {
                self.load_doc(&r.file)?;
                if !self.docs[&r.file].has_cursor {
                    self.pull_one(&r.file).await?;
                }
                let st = &self.docs[&r.file];
                st.has_cursor
                    && content_equal(
                        format,
                        &render_file_at(&st.doc, &r.path, format, Some(&disk)),
                        &disk,
                    )
            } else {
                self.remote_blob_plain_matches(&r, &plain).await == Some(true)
            };
            if same {
                return Ok(Some(if r.deleted {
                    OldCopy::Ask { file: r.file }
                } else {
                    OldCopy::Moved {
                        file: r.file,
                        to: r.path,
                    }
                }));
            }
        }
        Ok(None)
    }

    /// Asks whether a local file that may be an old copy of a deleted file is removed. Returns None when the file stays and is not uploaded yet (no terminal), Some(false) when the user keeps it as a new file.
    fn ask_remove_old_copy(&mut self, path: &str) -> Option<bool> {
        if !self.cfg.interactive {
            if !self.store.has_old_copy(path).unwrap_or(false) {
                tracing::warn!(
                    "file may be an old copy of a file deleted on the server, left alone and not uploaded"
                );
                tracing::debug!(%path, "old copy pending");
            }
            let _ = self.store.add_old_copy(path);
            return None;
        }
        Some(confirm(
            &format!(
                "{path} may be an old copy of a file deleted on the server. Remove the local copy? (N keeps it and syncs it as a new file)"
            ),
            true,
        ))
    }

    async fn create_local(&mut self, path: &str, c: Classified, stat: Stat) -> Result<()> {
        let kept = self.kept_after_delete.remove(path);
        let old = if kept {
            None
        } else {
            self.old_copy(path, &c).await?
        };
        let remove = match old {
            Some(OldCopy::Ask { file }) => match self.ask_remove_old_copy(path) {
                None => return Ok(()),
                Some(true) => Some((file, "old copy of a file deleted on the server".to_string())),
                Some(false) => None,
            },
            Some(OldCopy::Moved { file, to }) => Some((file, format!("old copy of {to}"))),
            None => None,
        };
        if let Some((file, message)) = remove {
            tracing::info!("old copy of a file deleted or moved on the server, removed here");
            tracing::debug!(%path, "{message}");
            self.root.remove_file(path)?;
            self.tags.remove(path);
            self.store.del_old_copy(path)?;
            self.audit(
                "delete",
                Fields {
                    path: Some(path.to_string()),
                    doc: Some(file),
                    message: Some(message),
                    ..Fields::default()
                },
            );
            return Ok(());
        }
        self.store.del_old_copy(path)?;
        let id = new_file_id();
        let key = self.path_key(path);
        let mut rec = Rec {
            file: id.clone(),
            ftype: c.ftype,
            format: c.format,
            path: path.to_string(),
            path_key: key.clone(),
            blob: None,
            deleted: false,
            rev: 0,
            last_hash: None,
            mtime_ms: stat.mtime_ms,
            size: stat.size,
            synced_blob: None,
            blob_pending: false,
        };
        if c.ftype.is_doc() {
            let bytes = self.root.read(path)?;
            let Ok(raw) = String::from_utf8(bytes.clone()) else {
                tracing::warn!("file is not valid UTF-8, not synced");
                tracing::debug!(%path, "not utf-8");
                return Ok(());
            };
            let doc = new_doc_for_client(self.client_id);
            if !apply_file_at(&doc, path, c.format.unwrap_or(Format::Text), &raw, LOCAL) {
                tracing::warn!("file does not parse, not synced yet");
                tracing::debug!(%path, "parse failed");
                return Ok(());
            }
            rec.last_hash = Some(sha256_hex(&bytes));
            self.files.insert(id.clone(), rec);
            self.by_key.insert(key, id.clone());
            self.docs.insert(
                id.clone(),
                DocState {
                    doc,
                    acked: empty_sv(),
                    ver: 1,
                    dirty: true,
                    seq: 0,
                    broken: false,
                    has_cursor: true,
                    snap_upto: 0,
                    snap_at: None,
                    last_used: Instant::now(),
                },
            );
            self.persist_doc(&id)?;
            self.persist_rec(&id)?;
            self.put_index(&id).await?;
        } else {
            self.files.insert(id.clone(), rec);
            self.by_key.insert(key, id.clone());
            self.persist_rec(&id)?;
            self.upload_blob_now(&id).await?;
        }
        Ok(())
    }

    // ---------- scan ----------

    pub async fn scan(&mut self) -> Result<()> {
        self.scan_inner(false).await
    }

    async fn scan_inner(&mut self, startup: bool) -> Result<()> {
        if !self.root.path.is_dir() {
            return fatal(1, "folder is missing. Is the drive mounted?");
        }
        self.root.reload_ignore();
        let paths = self.root.list();
        if startup && paths.is_empty() && !self.cfg.allow_mass_delete {
            let known = self
                .files
                .values()
                .filter(|r| !r.deleted && r.last_hash.is_some())
                .count();
            if known > 0 {
                return fatal(
                    1,
                    format!(
                        "folder is empty but {known} files are known. Refusing to continue. Use --allow-mass-delete if this is intended."
                    ),
                );
            }
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut fresh: Vec<(String, Classified, Stat)> = Vec::new();
        for path in &paths {
            let Some(stat) = self.root.stat(path) else {
                continue;
            };
            let Some(c) = classify_sized(path, stat.size) else {
                continue;
            };
            seen.insert(path.clone());
            match self.id_by_path(path) {
                Some(id) => {
                    let r = &self.files[&id];
                    let known = if r.ftype.is_doc() {
                        r.last_hash.is_some()
                    } else {
                        r.last_hash.is_some() && r.synced_blob.is_some()
                    };
                    if known && r.mtime_ms == stat.mtime_ms && r.size == stat.size {
                        continue;
                    }
                    if let Err(e) = self.reconcile(&id).await {
                        tracing::warn!("{e:#}");
                    }
                }
                None => fresh.push((path.clone(), c, stat)),
            }
        }
        let missing: Vec<String> = self
            .files
            .values()
            .filter(|r| {
                !r.deleted
                    && r.last_hash.is_some()
                    && !seen.contains(&r.path)
                    && self.root.stat(&r.path).is_none()
            })
            .map(|r| r.file.clone())
            .collect();
        let mut missing_left: Vec<String> = Vec::new();
        if !missing.is_empty() && !fresh.is_empty() {
            let mut remaining_fresh = Vec::new();
            let mut by_hash: HashMap<String, Vec<String>> = HashMap::new();
            for id in &missing {
                if let Some(h) = &self.files[id].last_hash {
                    by_hash.entry(h.clone()).or_default().push(id.clone());
                }
            }
            let mut renamed: HashSet<String> = HashSet::new();
            for (path, c, stat) in fresh {
                let h = self
                    .root
                    .resolve(&path)
                    .ok()
                    .and_then(|a| sha256_file(&a).ok());
                let hit = h.and_then(|h| {
                    by_hash.get_mut(&h).and_then(|v| {
                        v.iter()
                            .position(|id| self.files[id].ftype == c.ftype)
                            .map(|i| v.remove(i))
                    })
                });
                match hit {
                    Some(id) => {
                        renamed.insert(id.clone());
                        self.rename_rec(&id, &path).await?;
                    }
                    None => remaining_fresh.push((path, c, stat)),
                }
            }
            fresh = remaining_fresh;
            missing_left.extend(missing.into_iter().filter(|id| !renamed.contains(id)));
        } else {
            missing_left = missing;
        }
        if !missing_left.is_empty() {
            self.mass_guard(missing_left.len(), "local deletes")?;
        }
        for id in missing_left {
            self.local_deleted(&id).await?;
        }
        for (path, c, stat) in fresh {
            if let Err(e) = self.create_local(&path, c, stat).await {
                if e.downcast_ref::<Fatal>().is_some() {
                    return Err(e);
                }
                tracing::warn!("cannot add file: {e:#}");
                tracing::debug!(%path, "create failed");
            }
        }
        self.last_scan_ver += 1;
        Ok(())
    }

    // ---------- reconcile disk <-> CRDT ----------

    pub async fn reconcile(&mut self, id: &str) -> Result<()> {
        let Some(rec) = self.files.get(id).cloned() else {
            return Ok(());
        };
        if rec.deleted || self.collision_hold.contains(id) {
            return Ok(());
        }
        if !rec.ftype.is_doc() {
            return Box::pin(self.reconcile_blob(id)).await;
        }
        self.load_doc(id)?;
        let format = rec.format.unwrap_or(Format::Text);
        let has_cursor = self.docs[id].has_cursor;
        let mut disk_bytes = self.root.read(&rec.path).ok();
        if disk_bytes.is_none() {
            if rec.last_hash.is_some() {
                return Box::pin(self.local_deleted(id)).await;
            }
            if !has_cursor {
                return Ok(());
            }
        } else if !has_cursor {
            return Ok(());
        }
        let mut attempts = 0;
        loop {
            attempts += 1;
            let disk: Option<String> = match &disk_bytes {
                Some(b) => match String::from_utf8(b.clone()) {
                    Ok(s) => Some(s),
                    Err(_) => {
                        tracing::warn!("file is not valid UTF-8, left alone");
                        return Ok(());
                    }
                },
                None => None,
            };
            let disk_hash = disk_bytes.as_ref().map(|b| sha256_hex(b));
            let mut local_edit = false;
            if let (Some(d), Some(h)) = (&disk, &disk_hash)
                && (Some(h) != rec.last_hash.as_ref()
                    || self.files[id].last_hash.as_ref() != Some(h))
            {
                let st = self.docs.get_mut(id).unwrap();
                let mut ok = true;
                local_edit = detect_change(&st.doc, || {
                    ok = apply_file_at(&st.doc, &rec.path, format, d, LOCAL)
                });
                if !ok {
                    if self.invalid.insert(id.to_string()) {
                        tracing::warn!(path = %rec.path, "file is not valid, not synced until it is");
                    }
                    return Ok(());
                }
                self.invalid.remove(id);
            }
            let rendered = render_file_at(&self.docs[id].doc, &rec.path, format, disk.as_deref());
            let mut new_hash = disk_hash.clone();
            match &disk {
                Some(d) if *d == rendered => {}
                Some(d) if content_equal(format, &rendered, d) => {}
                _ => {
                    if let Some(h) = &disk_hash {
                        let now = self.root.read(&rec.path).ok().map(|b| sha256_hex(&b));
                        if now.as_ref() != Some(h) && attempts < 4 {
                            disk_bytes = self.root.read(&rec.path).ok();
                            continue;
                        }
                    }
                    let h = sha256_hex(rendered.as_bytes());
                    self.tag(&rec.path, &h);
                    let created = self.root.write_atomic(&rec.path, rendered.as_bytes())?;
                    for d in created {
                        self.store.add_dir(&d)?;
                    }
                    new_hash = Some(h);
                }
            }
            let stat = self.root.stat(&rec.path);
            if let Some(r) = self.files.get_mut(id) {
                r.last_hash = new_hash;
                if let Some(s) = stat {
                    r.mtime_ms = s.mtime_ms;
                    r.size = s.size;
                }
            }
            if local_edit {
                self.mark_dirty(id);
            }
            self.persist_rec(id)?;
            self.persist_doc(id)?;
            break;
        }
        self.push_diff(id).await
    }

    // ---------- blobs ----------

    async fn upload_blob_now(&mut self, id: &str) -> Result<()> {
        if self.conn.is_none() {
            self.store.add_pending("blob_up", id)?;
            if let Some(r) = self.files.get_mut(id) {
                r.blob_pending = true;
            }
            self.persist_rec(id)?;
            return Ok(());
        }
        self.spawn_upload(id);
        Ok(())
    }

    fn spawn_upload(&mut self, id: &str) {
        if !self.blob_inflight.insert(format!("up:{id}")) {
            return;
        }
        self.blob_inflight.insert(id.to_string());
        let Some(rec) = self.files.get(id) else {
            return;
        };
        let Ok(abs) = self.root.resolve(&rec.path) else {
            return;
        };
        let codec = self.cfg.codec.clone();
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let tx = self.blob_tx.clone();
        let (slots, budget) = (self.blob_slots.clone(), self.blob_budget.clone());
        let file = id.to_string();
        let root_stat = self.root.stat(&rec.path);
        tokio::spawn(async move {
            let _slot = slots.acquire_owned().await;
            let size_kb = std::fs::metadata(&abs)
                .map_or(1, |m| (m.len() as usize / 1024 + 1).min(BLOB_BUDGET_KB));
            let _mem = budget.acquire_many_owned(size_kb as u32).await;
            let res = tokio::task::spawn_blocking({
                let file = file.clone();
                let abs = abs.clone();
                move || codec.seal_file(Kind::Blob, &file, &abs)
            })
            .await;
            let msg = match res {
                Ok(Ok((sealed, plain))) => {
                    let blob = sha256_hex(&sealed);
                    match api.put_blob(&blob, bytes::Bytes::from(sealed)).await {
                        Ok(()) => BlobDone::Uploaded {
                            file,
                            blob,
                            plain,
                            stat: root_stat,
                        },
                        Err(e) => BlobDone::UploadFailed {
                            file,
                            err: format!("{e:#}"),
                        },
                    }
                }
                Ok(Err(e)) => BlobDone::UploadFailed {
                    file,
                    err: e.to_string(),
                },
                Err(e) => BlobDone::UploadFailed {
                    file,
                    err: e.to_string(),
                },
            };
            let _ = tx.send(msg);
        });
    }

    async fn flush_blob_uploads(&mut self) -> Result<()> {
        for id in self.store.pending("blob_up")? {
            match self.files.get(&id) {
                Some(r) if !r.deleted && self.root.stat(&r.path).is_some() => {
                    self.spawn_upload(&id)
                }
                _ => self.store.del_pending("blob_up", &id)?,
            }
        }
        Ok(())
    }

    async fn retry_blob_downloads(&mut self) {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|r| {
                !r.deleted && !r.ftype.is_doc() && r.blob.is_some() && r.synced_blob != r.blob
            })
            .map(|r| r.file.clone())
            .collect();
        for id in ids {
            if let Err(e) = self.on_remote_blob(&id).await {
                tracing::warn!("{e:#}");
            }
        }
    }

    async fn on_blob_done(&mut self, d: BlobDone) -> Result<()> {
        match d {
            BlobDone::Uploaded {
                file,
                blob,
                plain,
                stat,
            } => {
                self.blob_inflight.remove(&format!("up:{file}"));
                self.blob_inflight.remove(&file);
                self.store.del_pending("blob_up", &file)?;
                let Some(r) = self.files.get_mut(&file) else {
                    return Ok(());
                };
                r.blob = Some(blob.clone());
                r.blob_pending = false;
                r.last_hash = Some(plain);
                r.synced_blob = Some(blob);
                if let Some(s) = stat {
                    r.mtime_ms = s.mtime_ms;
                    r.size = s.size;
                }
                self.put_index(&file).await?;
            }
            BlobDone::UploadFailed { file, err } => {
                self.blob_inflight.remove(&format!("up:{file}"));
                self.blob_inflight.remove(&file);
                tracing::warn!("blob upload deferred: {err}");
                self.store.add_pending("blob_up", &file)?;
                self.retry_at = Instant::now() + Duration::from_secs(5);
            }
            BlobDone::Downloaded {
                file,
                blob,
                plain,
                tmp,
                expect_local,
            } => {
                self.blob_inflight.remove(&format!("down:{file}"));
                self.blob_inflight.remove(&file);
                self.dl_fails.remove(&file);
                let Some(rec) = self.files.get(&file).cloned() else {
                    let _ = std::fs::remove_file(&tmp);
                    return Ok(());
                };
                if rec.deleted || rec.blob.as_deref() != Some(blob.as_str()) {
                    let _ = std::fs::remove_file(&tmp);
                    return Ok(());
                }
                let now_local = self
                    .root
                    .resolve(&rec.path)
                    .ok()
                    .and_then(|a| sha256_file(&a).ok());
                if now_local != expect_local {
                    let _ = std::fs::remove_file(&tmp);
                    tracing::info!("file changed while downloading, keeping the local file");
                    self.sched_reconcile(&file, Duration::from_millis(100));
                    return Ok(());
                }
                self.tag(&rec.path, &plain);
                let created = self.root.install_file(&rec.path, &tmp)?;
                for d in created {
                    self.store.add_dir(&d)?;
                }
                let stat = self.root.stat(&rec.path);
                let r = self.files.get_mut(&file).unwrap();
                r.last_hash = Some(plain);
                r.synced_blob = Some(blob);
                if let Some(s) = stat {
                    r.mtime_ms = s.mtime_ms;
                    r.size = s.size;
                }
                self.persist_rec(&file)?;
            }
            BlobDone::DownloadFailed { file, err } => {
                self.blob_inflight.remove(&format!("down:{file}"));
                self.blob_inflight.remove(&file);
                let blob = self.files.get(&file).and_then(|r| r.blob.clone());
                if let Some(blob) = blob {
                    let n = match self.dl_fails.get(&file) {
                        Some(f) if f.blob == blob => f.n,
                        _ => 0,
                    };
                    if n == 0 {
                        tracing::warn!("blob download failed, retrying: {err}");
                    } else {
                        tracing::debug!("blob download failed again: {err}");
                    }
                    let delay = BLOB_RETRY[n.min(BLOB_RETRY.len() - 1)];
                    self.dl_fails.insert(
                        file,
                        DlFail {
                            blob,
                            n: n + 1,
                            next: Instant::now() + Duration::from_secs(delay),
                        },
                    );
                } else {
                    self.dl_fails.remove(&file);
                }
            }
        }
        Ok(())
    }

    fn spawn_download(&mut self, id: &str, expect_local: Option<String>) -> Result<()> {
        if self.blob_inflight.contains(&format!("down:{id}")) {
            return Ok(());
        }
        let Some(rec) = self.files.get(id) else {
            return Ok(());
        };
        let Some(blob) = rec.blob.clone() else {
            return Ok(());
        };
        let tmp = self.root.tmp_in(&rec.path)?;
        self.blob_inflight.insert(format!("down:{id}"));
        self.blob_inflight.insert(id.to_string());
        let codec = self.cfg.codec.clone();
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let tx = self.blob_tx.clone();
        let (slots, budget) = (self.blob_slots.clone(), self.blob_budget.clone());
        let file = id.to_string();
        tokio::spawn(async move {
            let _slot = slots.acquire_owned().await;
            let res: Result<(String, Vec<u8>)> = async {
                let data = api
                    .get_blob_budgeted(&blob, &budget, BLOB_BUDGET_KB)
                    .await?;
                if sha256_hex(&data.0) != blob {
                    bail!("blob hash mismatch");
                }
                let plain = codec
                    .open_vec(Kind::Blob, &file, data.0)
                    .map_err(|e| anyhow!("{e}"))?;
                drop(data.1);
                Ok((sha256_hex(&plain), plain))
            }
            .await;
            let msg = match res {
                Ok((plain_hash, plain)) => match crate::fs::write_synced(&tmp, &plain) {
                    Ok(()) => BlobDone::Downloaded {
                        file,
                        blob,
                        plain: plain_hash,
                        tmp,
                        expect_local,
                    },
                    Err(e) => {
                        let _ = std::fs::remove_file(&tmp);
                        BlobDone::DownloadFailed {
                            file,
                            err: e.to_string(),
                        }
                    }
                },
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    BlobDone::DownloadFailed {
                        file,
                        err: format!("{e:#}"),
                    }
                }
            };
            let _ = tx.send(msg);
        });
        Ok(())
    }

    async fn on_remote_blob(&mut self, id: &str) -> Result<()> {
        let Some(rec) = self.files.get(id).cloned() else {
            return Ok(());
        };
        if rec.deleted || rec.synced_blob.is_some() && rec.synced_blob == rec.blob {
            return Ok(());
        }
        let abs = self.root.resolve(&rec.path)?;
        let exists = self.root.stat(&rec.path).is_some();
        if !exists {
            return self.spawn_download(id, None);
        }
        let local = sha256_file(&abs)?;
        if rec.last_hash.is_none() || rec.synced_blob.is_none() {
            return Box::pin(self.reconcile_blob(id)).await;
        }
        if rec.last_hash.as_deref() != Some(local.as_str()) {
            let alt = self.unique_path(&rec.path);
            tracing::info!("file changed on both sides, keeping both");
            self.audit(
                "conflict",
                Fields {
                    path: Some(alt.clone()),
                    doc: Some(rec.file.clone()),
                    message: Some(format!(
                        "attachment changed on both sides, renamed from {}",
                        rec.path
                    )),
                    ..Fields::default()
                },
            );
            self.keep_blob_copy(&rec, &alt).await?;
            return self.spawn_download(id, None);
        }
        self.spawn_download(id, Some(local))
    }

    /// Moves the local blob of `rec` to `alt`, syncs it as a new file and registers the conflict.
    async fn keep_blob_copy(&mut self, rec: &Rec, alt: &str) -> Result<()> {
        self.root.rename(&rec.path, alt)?;
        if let Some(r) = self.files.get_mut(&rec.file) {
            r.last_hash = None;
            r.synced_blob = None;
        }
        self.persist_rec(&rec.file)?;
        let Some(stat) = self.root.stat(alt) else {
            return Ok(());
        };
        let Some(c) = classify_sized(alt, stat.size) else {
            return Ok(());
        };
        self.create_local(alt, c, stat).await?;
        if let Some(copy) = self.id_by_path(alt) {
            self.store.add_conflict(&copy, &rec.file, &rec.path)?;
        }
        Ok(())
    }

    async fn reconcile_blob(&mut self, id: &str) -> Result<()> {
        let Some(rec) = self.files.get(id).cloned() else {
            return Ok(());
        };
        let stat = self.root.stat(&rec.path);
        let Some(s) = stat else {
            if rec.synced_blob.is_some() && rec.last_hash.is_some() {
                self.local_deleted(id).await?;
            } else if rec.blob.is_some() {
                self.spawn_download(id, None)?;
            }
            return Ok(());
        };
        if rec.synced_blob.is_some() && rec.mtime_ms == s.mtime_ms && rec.size == s.size {
            return Ok(());
        }
        let abs = self.root.resolve(&rec.path)?;
        let plain = sha256_file(&abs)?;
        if rec.synced_blob.is_some() && rec.last_hash.as_deref() == Some(plain.as_str()) {
            let r = self.files.get_mut(id).unwrap();
            r.mtime_ms = s.mtime_ms;
            r.size = s.size;
            return self.persist_rec(id);
        }
        if rec.synced_blob.is_none() && rec.blob.is_some() {
            let remote_matches = self.remote_blob_plain_matches(&rec, &plain).await;
            match remote_matches {
                Some(true) => {
                    let r = self.files.get_mut(id).unwrap();
                    r.last_hash = Some(plain);
                    r.synced_blob = rec.blob.clone();
                    r.mtime_ms = s.mtime_ms;
                    r.size = s.size;
                    return self.persist_rec(id);
                }
                Some(false) => {
                    let alt = self.unique_path(&rec.path);
                    tracing::info!("same path on both sides, keeping both");
                    self.audit(
                        "conflict",
                        Fields {
                            path: Some(alt.clone()),
                            doc: Some(rec.file.clone()),
                            message: Some(format!(
                                "attachment differs from the synced file, renamed from {}",
                                rec.path
                            )),
                            ..Fields::default()
                        },
                    );
                    self.keep_blob_copy(&rec, &alt).await?;
                    self.spawn_download(id, None)?;
                    return Ok(());
                }
                None => return Ok(()),
            }
        }
        self.upload_blob_now(id).await
    }

    async fn remote_blob_plain_matches(&self, rec: &Rec, local_plain: &str) -> Option<bool> {
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let blob = rec.blob.clone()?;
        let data = api
            .get_blob_budgeted(&blob, &self.blob_budget, BLOB_BUDGET_KB)
            .await
            .ok()?;
        let plain = self
            .cfg
            .codec
            .open_vec(Kind::Blob, &rec.file, data.0)
            .ok()?;
        Some(sha256_hex(&plain) == local_plain)
    }

    // ---------- tick ----------

    async fn on_tick(&mut self) -> Result<()> {
        let now = Instant::now();
        let due: Vec<String> = self
            .sched
            .iter()
            .filter(|(_, t)| **t <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for id in due {
            self.sched.remove(&id);
            if let Err(e) = self.reconcile(&id).await {
                if e.downcast_ref::<Fatal>().is_some() {
                    return Err(e);
                }
                tracing::warn!("{e:#}");
            }
        }
        let expired: Vec<usize> = self
            .parked
            .iter()
            .enumerate()
            .filter(|(_, p)| now.duration_since(p.at) >= RENAME_WINDOW)
            .map(|(i, _)| i)
            .collect();
        if !expired.is_empty() {
            let mut ids = Vec::new();
            for i in expired.into_iter().rev() {
                ids.push(self.parked.remove(i).file);
            }
            let real: Vec<String> = ids
                .into_iter()
                .filter(|id| {
                    self.files
                        .get(id)
                        .is_some_and(|r| !r.deleted && self.root.stat(&r.path).is_none())
                })
                .collect();
            if !real.is_empty() {
                self.mass_guard(real.len(), "local deletes")?;
                for id in real {
                    self.local_deleted(&id).await?;
                }
            }
        }
        self.tags.retain(|_, t| t.until > now);
        if !self.cfg.once && self.ready && now >= self.next_scan {
            self.next_scan = now + SAFETY_SCAN;
            self.scan().await?;
        }
        let idle: Vec<String> = self
            .docs
            .iter()
            .filter(|(id, st)| {
                !st.dirty
                    && st.last_used.elapsed() > Duration::from_secs(60)
                    && !self.sched.contains_key(*id)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for id in idle {
            self.docs.remove(&id);
        }
        let due: Vec<String> = self
            .dl_fails
            .iter()
            .filter(|(_, f)| now >= f.next)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            let live = self
                .files
                .get(&id)
                .is_some_and(|r| !r.deleted && r.blob.is_some() && r.synced_blob != r.blob)
                && self.files.get(&id).and_then(|r| r.blob.as_ref())
                    == self.dl_fails.get(&id).map(|f| &f.blob);
            if !live {
                self.dl_fails.remove(&id);
                continue;
            }
            if let Some(f) = self.dl_fails.get_mut(&id) {
                f.next = now + Duration::from_secs(3600);
            }
            if let Err(e) = self.on_remote_blob(&id).await {
                tracing::warn!("{e:#}");
            }
        }
        if self.conn.is_some() && now >= self.retry_at && self.synced_once {
            self.retry_at = now + Duration::from_secs(5);
            self.send_pending_index().await?;
            self.flush_blob_uploads().await?;
            for id in self.store.dirty_docs()? {
                if self.files.get(&id).is_some_and(|r| !r.deleted)
                    && let Err(e) = self.push_diff(&id).await
                {
                    tracing::debug!("{e:#}");
                }
            }
        }
        Ok(())
    }

    async fn shutdown_flush(&mut self) {
        tracing::info!("shutting down");
        let work = async {
            let _ = self.scan().await;
            let ids: Vec<String> = self.sched.keys().cloned().collect();
            for id in ids {
                self.sched.remove(&id);
                let _ = self.reconcile(&id).await;
            }
            let _ = self.send_pending_index().await;
            for id in self.store.dirty_docs().unwrap_or_default() {
                let _ = self.push_diff(&id).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(5), work)
            .await
            .is_err()
        {
            tracing::warn!("flush did not finish in 5 seconds");
        }
        self.set_state("stopped");
    }

    // ---------- history and restore ----------

    fn doc_for_path(&self, path: &str) -> Result<(String, Format)> {
        let n = normalize_path(path).map_err(|_| anyhow!("invalid path"))?;
        let rec = self
            .rec_by_path(&n)
            .filter(|r| !r.deleted && r.ftype.is_doc())
            .ok_or_else(|| anyhow!("file is not synced"))?;
        Ok((rec.file.clone(), rec.format.unwrap_or(Format::Text)))
    }

    async fn run_action(&mut self, a: Action) -> Result<()> {
        match a {
            Action::RestoreDeleted { path } => self.restore_deleted(&path).await?,
            Action::Restore { path, upto } => {
                let n = normalize_path(&path).map_err(|_| anyhow!("invalid path"))?;
                if self
                    .rec_by_path(&n)
                    .is_some_and(|r| !r.deleted && !r.ftype.is_doc())
                {
                    return self.restore_blob_version(&n, upto).await;
                }
                let (id, format) = self.doc_for_path(&path)?;
                let conn = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
                let upto = match upto {
                    Some(u) => u,
                    None => {
                        let list = list_versions(&conn, &id).await?;
                        list.iter()
                            .map(|v| v.upto)
                            .max()
                            .ok_or_else(|| anyhow!("no versions"))?
                    }
                };
                let text = self.version_text(&conn, &id, format, upto).await?;
                self.load_doc(&id)?;
                {
                    let st = self.docs.get_mut(&id).unwrap();
                    apply_file(&st.doc, format, &text, crate::codec::RESTORE);
                }
                self.mark_dirty(&id);
                self.persist_doc(&id)?;
                self.reconcile(&id).await?;
                self.audit(
                    "restore",
                    Fields {
                        path: Some(path.clone()),
                        doc: Some(id.clone()),
                        upto: Some(upto),
                        ..Fields::default()
                    },
                );
                self.flush_audit().await;
                eprintln!("restored version {upto}");
            }
            Action::Conflict { path, resolve } => self.resolve_conflict(&path, resolve).await?,
        }
        Ok(())
    }

    async fn fetch_blob(&self, file: &str, hash: &str) -> Result<Vec<u8>> {
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let data = api.get_blob(hash).await?;
        if sha256_hex(&data) != hash {
            bail!("blob hash mismatch");
        }
        self.cfg
            .codec
            .open_vec(Kind::Blob, file, data)
            .map_err(|e| anyhow!("{e}"))
    }

    fn write_blob_local(&mut self, id: &str, blob: &str, plain: &[u8]) -> Result<()> {
        let path = self.files[id].path.clone();
        let tmp = self.root.tmp_in(&path)?;
        std::fs::write(&tmp, plain)?;
        let hash = sha256_hex(plain);
        self.tag(&path, &hash);
        let created = self.root.install_file(&path, &tmp)?;
        for d in created {
            self.store.add_dir(&d)?;
        }
        let stat = self.root.stat(&path);
        let r = self.files.get_mut(id).unwrap();
        r.blob = Some(blob.to_string());
        r.synced_blob = Some(blob.to_string());
        r.last_hash = Some(hash);
        if let Some(s) = stat {
            r.mtime_ms = s.mtime_ms;
            r.size = s.size;
        }
        Ok(())
    }

    async fn restore_blob_version(&mut self, path: &str, rev: Option<i64>) -> Result<()> {
        let rev = rev.ok_or_else(|| anyhow!("give the version with --version"))?;
        let rec = self
            .rec_by_path(path)
            .filter(|r| !r.deleted && !r.ftype.is_doc())
            .cloned()
            .ok_or_else(|| anyhow!("file is not synced"))?;
        let conn = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let v = blob_versions(&conn, &self.cfg.codec, &rec.file)
            .await?
            .into_iter()
            .find(|v| v.rev == rev)
            .ok_or_else(|| anyhow!("version is gone"))?;
        let plain = self.fetch_blob(&rec.file, &v.blob).await?;
        self.write_blob_local(&rec.file, &v.blob, &plain)?;
        self.put_index(&rec.file).await?;
        self.audit(
            "restore",
            Fields {
                path: Some(rec.path.clone()),
                doc: Some(rec.file.clone()),
                message: Some(format!("restored version {rev}")),
                ..Fields::default()
            },
        );
        self.flush_audit().await;
        eprintln!("restored version {rev}");
        Ok(())
    }

    async fn restore_deleted(&mut self, path: &str) -> Result<()> {
        let n = normalize_path(path).map_err(|_| anyhow!("invalid path"))?;
        let key = fold_path(&n);
        let mut found: Vec<&Rec> = self
            .files
            .values()
            .filter(|r| r.deleted && fold_path(&r.path) == key)
            .collect();
        found.sort_by(|a, b| a.file.cmp(&b.file));
        let id = match found.as_slice() {
            [] => bail!("no deleted file with this path"),
            [one] => one.file.clone(),
            many => {
                for r in many {
                    eprintln!("{}  {}  {}", r.file, r.ftype.as_str(), r.path);
                }
                bail!("several deleted files had this path");
            }
        };
        let rec = self.files[&id].clone();
        let conn = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let mut blob: Option<(String, Vec<u8>)> = None;
        if rec.ftype.is_doc() {
            self.load_doc(&id)?;
            self.docs.get_mut(&id).unwrap().seq = 0;
            self.pull_one(&id).await?;
        } else {
            let newest = blob_versions(&conn, &self.cfg.codec, &id)
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| anyhow!("the server has no copy of this file any more"))?;
            let plain = self.fetch_blob(&id, &newest.blob).await?;
            blob = Some((newest.blob, plain));
        }
        let mut new_path = rec.path.clone();
        if self.by_key.contains_key(&self.path_key(&new_path)) {
            new_path = self.unique_path(&new_path);
        }
        let new_key = self.path_key(&new_path);
        {
            let r = self.files.get_mut(&id).unwrap();
            r.deleted = false;
            r.format = format_for(&new_path, r.ftype);
            r.path = new_path.clone();
            r.path_key = new_key.clone();
            r.last_hash = None;
            r.synced_blob = None;
            r.mtime_ms = 0;
            r.size = 0;
        }
        self.by_key.insert(new_key, id.clone());
        if let Some((hash, plain)) = blob {
            self.write_blob_local(&id, &hash, &plain)?;
        }
        self.put_index(&id).await?;
        if rec.ftype.is_doc() {
            self.reconcile(&id).await?;
        }
        self.audit(
            "restore",
            Fields {
                path: Some(new_path.clone()),
                doc: Some(id.clone()),
                message: Some("restored deleted file".into()),
                ..Fields::default()
            },
        );
        self.flush_audit().await;
        eprintln!("restored {new_path}");
        Ok(())
    }

    async fn resolve_conflict(&mut self, path: &str, resolve: Resolve) -> Result<()> {
        let n = normalize_path(path).map_err(|_| anyhow!("invalid path"))?;
        let key = fold_path(&n);
        let row = self
            .store
            .conflicts()?
            .into_iter()
            .find(|c| {
                fold_path(&c.orig_path) == key
                    || self
                        .files
                        .get(&c.file)
                        .is_some_and(|r| !r.deleted && fold_path(&r.path) == key)
            })
            .ok_or_else(|| anyhow!("no pending conflict for this path"))?;
        let mine = self
            .files
            .get(&row.file)
            .filter(|r| !r.deleted)
            .cloned()
            .ok_or_else(|| anyhow!("the conflict copy no longer exists"))?;
        match resolve {
            Resolve::KeepBoth => {}
            Resolve::KeepTheirs => {
                self.remove_local(&mine)?;
                self.local_deleted(&row.file).await?;
            }
            Resolve::KeepMine => {
                if let Some(theirs) = self.files.get(&row.other).filter(|r| !r.deleted).cloned() {
                    self.remove_local(&theirs)?;
                    self.local_deleted(&row.other).await?;
                }
                self.move_rec(&row.file, &row.orig_path).await?;
            }
        }
        self.store.del_conflicts_of(&row.file)?;
        eprintln!("resolved {}", row.orig_path);
        Ok(())
    }

    async fn version_text(
        &self,
        conn: &Conn,
        id: &str,
        format: Format,
        upto: i64,
    ) -> Result<String> {
        match conn
            .request(|rid| ClientMsg::GetSnapshot {
                id: rid,
                doc: id.to_string(),
                upto,
            })
            .await?
        {
            ServerMsg::SnapshotData { data, .. } => {
                let bytes = self
                    .cfg
                    .codec
                    .open(Kind::Snapshot, id, &b64d(&data)?)
                    .map_err(|e| anyhow!("{e}"))?;
                let tmp = crate::codec::new_doc();
                apply_update(&tmp, &bytes, REMOTE).map_err(|e| anyhow!("{e}"))?;
                Ok(render_file(&tmp, format, None))
            }
            ServerMsg::Error { message, .. } => bail!("{message}"),
            other => bail!("unexpected reply: {other:?}"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct BlobVer {
    pub rev: i64,
    pub blob: String,
    pub created: i64,
    pub device: Option<String>,
    pub size: i64,
}

/// The older blobs of a file, newest first.
pub async fn blob_versions(conn: &Conn, codec: &Codec, file: &str) -> Result<Vec<BlobVer>> {
    match conn
        .request(|rid| ClientMsg::BlobVersions {
            id: rid,
            file: file.to_string(),
        })
        .await?
    {
        ServerMsg::BlobVersions { list, .. } => Ok(list
            .into_iter()
            .map(|v| {
                let device = b64d(&v.meta)
                    .ok()
                    .and_then(|raw| codec.open(Kind::Meta, file, &raw).ok())
                    .and_then(|p| serde_json::from_slice::<serde_json::Value>(&p).ok())
                    .and_then(|m| m.get("dev").and_then(|d| d.as_str()).map(str::to_string));
                BlobVer {
                    rev: v.rev,
                    blob: v.blob,
                    created: v.created,
                    device,
                    size: v.size,
                }
            })
            .collect()),
        ServerMsg::Error { message, .. } => bail!("{message}"),
        other => bail!("unexpected reply: {other:?}"),
    }
}

pub async fn list_versions(conn: &Conn, doc: &str) -> Result<Vec<VersionInfo>> {
    match conn
        .request(|rid| ClientMsg::Versions {
            id: rid,
            doc: doc.to_string(),
        })
        .await?
    {
        ServerMsg::Versions { list, .. } => Ok(list),
        ServerMsg::Error { message, .. } => bail!("{message}"),
        other => bail!("unexpected reply: {other:?}"),
    }
}
