use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use tokio::sync::{Semaphore, mpsc, watch};
use yrs::Doc;

mod blobs;
mod conflicts;
mod state;
use state::Files;

use crate::attachment::{
    AttachmentChange, AttachmentChangeInput, RenameChange, RenameChangeInput, attachment_change, rename_change,
};
use crate::audit::{self, Fields, Origin};
use crate::classify::{Classified, MIB, Rules, classify, classify_sized, converts_to, format_for, shared_plugins_path};
use crate::codec::{
    LOCAL, REMOTE, apply_update, detect_change, doc_sv, empty_sv, encode_diff, encode_full, new_doc,
    new_doc_for_client, sv_advance_for, sv_merge, update_clients,
};
use crate::crypto::{Codec, Kind};
use crate::fs::{Root, SharedRules, Stat, sha256_file};
use crate::keys::{self, base_key};
use crate::merge::{is_disk_edit, merge_changed_during_write, merge_data, merge_disk_edit, merge_id_lists};
use crate::models::{Format, apply_file, content_equal, render_file};
use crate::paths::{base_of, compile_allowlist, dir_of, ext_of, fold_path, normalize_path};
use crate::remote_delete::{RemoteDelete, RemoteDeleteInput, remote_delete};
use crate::settings::{SettingsState, detect_config_dir, is_settings_path, settings_on_disk};
use crate::store::{DocRow, FileRow, Store};
use crate::transport::{Conn, Event, b64d, b64e, run_connection};
use crate::unknown::UnknownSeen;
use blobs::{BlobDone, Blobs};
pub use blobs::{BlobVer, blob_versions};
use obsink_protocol::frames::{AUDIT_QUEUE_LIMIT, AuditKind, ClientMsg, Entry, EntryType, ServerMsg, VersionInfo};
use obsink_protocol::ids::{FileType, new_file_id, sha256_hex};
use obsink_protocol::limits::{COMPACT_AGED_AGE, COMPACT_AGED_MIN_CHANGES};
use obsink_protocol::time::now_ms;
use obsink_protocol::timers::{BLOB_RETRY, COLLISION_WAIT, SELF_WRITE_TTL};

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

impl Fatal {
    pub fn error(code: i32, message: impl Into<String>) -> anyhow::Error {
        Fatal {
            code,
            msg: message.into(),
        }
        .into()
    }
}

pub fn fatal<T>(code: i32, message: impl Into<String>) -> Result<T> {
    Err(Fatal::error(code, message))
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
    pub pull_batch: usize,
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
    fn set_stat(&mut self, stat: Option<Stat>) {
        if let Some(found) = stat {
            self.mtime_ms = found.mtime_ms;
            self.size = found.size;
        }
    }

    fn row(&self) -> FileRow {
        FileRow {
            file: self.file.clone(),
            path: self.path.clone(),
            path_key: self.path_key.clone(),
            ftype: self.ftype,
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

    fn from_row(file_record: FileRow) -> Rec {
        let ftype = file_record.ftype;
        Rec {
            format: format_for(&file_record.path, ftype),
            file: file_record.file,
            ftype,
            path: file_record.path,
            path_key: file_record.path_key,
            blob: file_record.blob,
            deleted: file_record.deleted,
            rev: file_record.rev,
            last_hash: file_record.last_hash,
            mtime_ms: file_record.mtime_ms,
            size: file_record.size as u64,
            synced_blob: file_record.synced_blob,
            blob_pending: file_record.blob_pending,
        }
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
    hash: Option<String>,
    at: Instant,
}

const INVALID_PATH: &str = "invalid path";
const CANNOT_READ: &str = "cannot read a file";

/// The text of a file that can be compared or merged by its values. None when it is not UTF-8, when it has a byte
/// order mark, which the parsers of the two clients read differently, or a number of 16 digits or more, which the
/// plugin cannot read exactly.
fn compared_text(bytes: &[u8]) -> Option<&str> {
    let long_number = bytes.split(|byte| !byte.is_ascii_digit()).any(|run| run.len() >= 16);
    std::str::from_utf8(bytes)
        .ok()
        .filter(|text| !long_number && !text.starts_with('\u{feff}'))
}

#[derive(Debug)]
struct RenameFailed;

impl std::fmt::Display for RenameFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("rename failed")
    }
}

fn unexpected_reply(reply: &ServerMsg) -> anyhow::Error {
    anyhow!("unexpected reply: {reply:?}")
}

enum OldCopy {
    Ask { file: String },
    Moved { file: String, to: String },
}

const SAFETY_SCAN: Duration = Duration::from_secs(30);
const NEW_DOC_DELAY: Duration = Duration::from_millis(1500);
const TAG_TTL: Duration = SELF_WRITE_TTL;
const TICK: Duration = Duration::from_millis(250);
/// Live deletes within this time of each other are checked as one batch.
const LIVE_DELETE_WAIT: Duration = Duration::from_millis(500);
const CONN_CLOSE_WAIT: Duration = Duration::from_secs(2);
const RECONCILE_DEBOUNCE: Duration = Duration::from_millis(60);
const UNSETTLED_RECONCILE: Duration = Duration::from_millis(100);
const PENDING_RETRY: Duration = Duration::from_secs(5);
const DOC_IDLE: Duration = Duration::from_secs(60);
/// Keeps a download that runs now out of the next retry round.
const DOWNLOAD_HOLD: Duration = Duration::from_secs(3600);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

const RENAME_WINDOW: Duration = Duration::from_millis(1500);
const BLOB_BUDGET_KB: usize = 256 * 1024;
pub const PULL_BATCH: usize = 24;

pub fn confirm(message: &str, interactive: bool) -> bool {
    if !interactive {
        return false;
    }
    use std::io::Write;
    eprint!("{message} [y/N] ");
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
    files: Files,
    by_key: HashMap<String, String>,
    docs: HashMap<String, DocState>,
    conn: Option<Arc<Conn>>,
    index_rev: i64,
    ready: bool,
    synced_once: bool,
    ever_connected: bool,
    first_run: bool,
    enrolled_ms: Option<i64>,
    tags: HashMap<String, Tag>,
    /// Live index entries that wait behind a delete, and when to apply them.
    live_batch: Vec<Entry>,
    live_due: Instant,
    blobs: Blobs,
    kept_after_delete: HashSet<String>,
    /// The rev of the first entry that failed to apply on this connection.
    failed_rev: Option<i64>,
    /// True when this connection applied an index pull, so a live entry leaves no gap before it.
    index_caught_up: bool,
    /// Revs of own confirmed changes that the saved index rev did not reach yet.
    own_revs: HashSet<i64>,
    action_done: bool,
    audit_q: Vec<(AuditKind, String)>,
    unknown: UnknownSeen,
    retry_at: Instant,
    /// A send failed on this connection. It goes again at the next one.
    send_failed: bool,
    allowlist_retry_at: Instant,
    last_scan_ver: u64,
    next_scan: Instant,
    settings: SettingsState,
    rules: Rules,
}

fn load_client_id(store: &Store) -> Result<u64> {
    if let Some(client) = store
        .meta_get(keys::CLIENT_ID)?
        .and_then(|value| value.parse::<u64>().ok())
    {
        return Ok(client);
    }
    let client = (rand::random::<u32>() as u64).max(1);
    store.meta_set(keys::CLIENT_ID, &client.to_string())?;
    Ok(client)
}

fn load_enrolled_ms(store: &Store, first_run: bool) -> Result<Option<i64>> {
    if first_run && store.meta_get(keys::ENROLLED_AT)?.is_none() {
        store.meta_set(keys::ENROLLED_AT, &now_ms().to_string())?;
    }
    Ok(store
        .meta_get(keys::ENROLLED_AT)?
        .and_then(|value| value.parse::<i64>().ok()))
}

struct Channels {
    net_rx: mpsc::UnboundedReceiver<Event>,
    fs_rx: mpsc::UnboundedReceiver<FsEvent>,
    blob_rx: mpsc::UnboundedReceiver<BlobDone>,
    tick: tokio::time::Interval,
    shutdown: watch::Receiver<bool>,
}

#[derive(Default)]
struct FirstSyncCounts {
    upload: usize,
    old: usize,
    ask: usize,
    different: usize,
}

fn print_first_sync(counts: &FirstSyncCounts, both: usize, download: usize) {
    eprintln!("First sync of a folder that already has files:");
    eprintln!("  to upload:      {}", counts.upload);
    eprintln!("  to download:    {download}");
    eprintln!("  same path on both sides: {both}");
    eprintln!("  old copies (moved on the server), removed here: {}", counts.old);
    eprintln!(
        "  maybe old copies (deleted on the server), kept until you decide: {}",
        counts.ask
    );
    eprintln!(
        "  deleted on the server, different here, uploaded as new: {}",
        counts.different
    );
    eprintln!("Same-path files that differ keep both versions. The shared plugin list is merged.");
}

fn new_local_rec(id: &str, path: &str, classified: &Classified, file_stat: &Stat, path_key: String) -> Rec {
    Rec {
        file: id.to_string(),
        ftype: classified.ftype,
        format: classified.format,
        path: path.to_string(),
        path_key,
        blob: None,
        deleted: false,
        rev: 0,
        last_hash: None,
        mtime_ms: file_stat.mtime_ms,
        size: file_stat.size,
        synced_blob: None,
        blob_pending: false,
    }
}

type FreshFile = (String, Classified, Stat);

/// What a pass hands to the next one when the file changed before the write.
struct Earlier {
    /// The text that was read. The doc holds it now.
    read: String,
    local_edit: bool,
    attempts: u32,
}

enum Pass {
    Retry(Earlier),
    Skip,
    Done,
}

fn mark_snapshot(doc_state: &mut DocState, upto: i64) {
    doc_state.seq = doc_state.seq.max(upto);
    doc_state.has_cursor = true;
    doc_state.snap_upto = upto;
}

fn debug_msg(args: std::fmt::Arguments) {
    tracing::debug!("{args}");
}

fn warn_msg(args: std::fmt::Arguments) {
    tracing::warn!("{args}");
}

fn info_msg(args: std::fmt::Arguments) {
    tracing::info!("{args}");
}

fn warn_err(error: &anyhow::Error) {
    tracing::warn!("{error:#}");
}

fn debug_err(error: &anyhow::Error) {
    tracing::debug!("{error:#}");
}

fn is_fatal(error: &anyhow::Error) -> bool {
    error.downcast_ref::<Fatal>().is_some()
}

type FileMaps = (Files, HashMap<String, String>);

fn load_files(store: &Store) -> Result<FileMaps> {
    let mut files = Files::default();
    let mut by_key = HashMap::new();
    for row in store.files()? {
        let file_record = Rec::from_row(row);
        if !file_record.deleted {
            by_key.insert(file_record.path_key.clone(), file_record.file.clone());
        }
        files.insert(file_record.file.clone(), file_record);
    }
    Ok((files, by_key))
}

impl Engine {
    pub fn new(config: EngineCfg) -> Result<Engine> {
        let root = Root::open(&config.root).with_context(|| format!("cannot open folder {}", config.root.display()))?;
        let store = Store::open(&config.state_db)?;
        let client_id = load_client_id(&store)?;
        let first_run = store.meta_get(keys::INITIALIZED)?.is_none();
        let enrolled_ms = load_enrolled_ms(&store, first_run)?;
        let (mut files, by_key) = load_files(&store)?;
        for id in store.pending(keys::PENDING_INDEX_PUT)? {
            files.set_pending_index(&id, true);
        }
        let index_rev = store.meta_int(keys::INDEX_REV)?;
        let unknown_rows = store.unknown_files()?;
        let mut engine = Engine {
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
            tags: HashMap::new(),
            live_batch: Vec::new(),
            live_due: Instant::now(),
            blobs: Blobs::new(config.max_parallel),
            kept_after_delete: HashSet::new(),
            failed_rev: None,
            index_caught_up: false,
            own_revs: HashSet::new(),
            action_done: false,
            audit_q: Vec::new(),
            unknown: UnknownSeen::default(),
            retry_at: Instant::now(),
            send_failed: false,
            allowlist_retry_at: Instant::now(),
            last_scan_ver: 0,
            next_scan: Instant::now() + SAFETY_SCAN,
            settings: SettingsState::default(),
            rules: Rules::default(),
            cfg: config,
        };
        for id in engine.store.dirty_docs()? {
            if engine.files.get(&id).is_some_and(|file_record| file_record.deleted) {
                engine.drop_unsent(&id)?;
            }
        }
        engine.reload_settings();
        for crate::store::UnknownFile { file, ftype } in unknown_rows {
            engine.report_unknown("file type", &file, &ftype);
        }
        Ok(engine)
    }

    /// The rules of this engine, for the watcher.
    pub fn shared_rules(&self) -> SharedRules {
        self.root.rules.clone()
    }

    /// Reads the synced settings again. A changed value brings the next scan forward.
    fn reload_settings(&mut self) {
        self.reload_settings_with(Vec::new());
    }

    /// Looks for the config folder in the entries before they are applied, so that their files classify right.
    fn detect_config(&mut self, entries: &[Entry]) {
        let incoming: Vec<String> = entries
            .iter()
            .filter(|entry| !entry.deleted && entry.kind == EntryType::Known(FileType::Config))
            .filter_map(|entry| self.decode_meta(entry).ok())
            .filter(|path| is_settings_path(path))
            .collect();
        if !incoming.is_empty() {
            self.reload_settings_with(incoming);
        }
    }

    /// `incoming` holds the settings files that the server has and that have no record yet. Only a settings file
    /// of type config names the config folder. Files on disk have no type, so they count only when the records and
    /// `incoming` hold none.
    fn reload_settings_with(&mut self, incoming: Vec<String>) {
        let mut found: Vec<String> = self
            .files
            .values()
            .filter(|file_record| !file_record.deleted && file_record.ftype == FileType::Config)
            .map(|file_record| file_record.path.clone())
            .filter(|path| is_settings_path(path))
            .chain(incoming)
            .collect();
        if found.is_empty() {
            found = settings_on_disk(&self.root.path);
        }
        self.rules.config_dir = detect_config_dir(found);
        if self.settings.reload(&self.root.path, &self.rules.config_dir) {
            self.next_scan = Instant::now();
        }
        self.rules.large_file_bytes = u64::from(self.settings.current.large_file_limit_mib) * MIB;
        self.rules.allow = compile_allowlist(&self.settings.current.allowlist).expect("the settings were checked");
        self.root
            .rules
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone_from(&self.rules);
    }

    /// False for a path that this device leaves alone, on disk and on the server.
    fn synced(&self, path: &str) -> bool {
        classify(path, &self.rules).is_some()
    }

    /// Classifies a file on disk by its path and size.
    fn classify_path(&self, path: &str) -> Option<Classified> {
        let size = self.root.stat(path).ok().flatten().map_or(0, |found| found.size);
        classify_sized(path, size, &self.rules)
    }

    // ---------- main loop ----------

    pub async fn run(mut self, fs_rx: mpsc::UnboundedReceiver<FsEvent>, shutdown: watch::Receiver<bool>) -> Result<()> {
        if !self.cfg.root.is_dir() {
            return fatal(1, format!("folder {} does not exist", self.cfg.root.display()));
        }
        let (net_tx, net_rx) = mpsc::unbounded_channel();
        let (stop_tx, stop_rx) = watch::channel(false);
        let conn_task = tokio::spawn(run_connection(
            self.cfg.base_url.clone(),
            self.cfg.auth.clone(),
            net_tx,
            stop_rx,
        ));
        let blob_rx = self.blobs.receiver.take().expect("blob rx");
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        self.set_state("offline");
        if self.ready
            && let Err(error) = self.scan_once(true).await
        {
            if is_fatal(&error) {
                return Err(error);
            }
            tracing::warn!("startup scan failed: {error:#}");
        }
        let mut chans = Channels {
            net_rx,
            fs_rx,
            blob_rx,
            tick,
            shutdown,
        };
        let result = loop {
            let Some(step) = self.next_step(&mut chans).await else {
                self.shutdown_flush().await;
                break Ok(());
            };
            if let Some(done) = self.after_step(step).await {
                break done;
            }
        };
        let _ = stop_tx.send(true);
        let _ = tokio::time::timeout(CONN_CLOSE_WAIT, conn_task).await;
        self.set_state("stopped");
        result
    }

    /// Waits for the next event and handles it. Returns None on shutdown.
    async fn next_step(&mut self, chans: &mut Channels) -> Option<Result<()>> {
        let step = tokio::select! {
            Some(event) = chans.net_rx.recv() => self.on_net(event).await,
            Some(event) = chans.fs_rx.recv() => self.on_fs(event).await,
            Some(done) = chans.blob_rx.recv() => self.on_blob_done(done).await,
            _ = chans.tick.tick() => self.on_tick().await,
            _ = chans.shutdown.changed() => return None,
        };
        Some(step)
    }

    /// Reports a step error and flushes the audit queue. Returns the final result when the loop must end.
    async fn after_step(&mut self, mut step: Result<()>) -> Option<Result<()>> {
        if step.is_ok() && self.synced_once && self.conn.is_some() {
            step = self.pull_allowed().await;
        }
        if let Err(error) = step {
            if is_fatal(&error) {
                return Some(Err(error));
            }
            warn_err(&error);
            self.audit_error(format!("{error:#}"));
        }
        self.flush_audit().await;
        if self.cfg.once && self.send_failed && self.synced_once && self.files.is_quiet() && self.live_batch.is_empty()
        {
            return Some(fatal(1, "a change was not sent, run the sync again"));
        }
        if self.cfg.once && self.is_idle() {
            self.flush_audit().await;
            return Some(Ok(()));
        }
        None
    }

    fn set_state(&self, state_text: &str) {
        let _ = self.store.meta_set(keys::CONN_STATE, state_text);
    }

    fn is_idle(&self) -> bool {
        self.synced_once
            && self.conn.is_some()
            && !self.allowlist_due()
            && self.files.is_quiet()
            && self.live_batch.is_empty()
            && self.files.pending_index_count() == 0
            && self
                .store
                .pending(keys::PENDING_BLOB_UP)
                .map(|path| path.is_empty())
                .unwrap_or(false)
            && self.store.dirty_docs().is_ok_and(|ids| {
                ids.iter()
                    .all(|id| self.files.get(id).is_some_and(|file_record| file_record.rev == 0))
            })
            && (self.cfg.action.is_none() || self.action_done)
    }

    async fn on_connected(&mut self, connection: Arc<Conn>, server_rev: i64, epoch: &str) -> Result<()> {
        tracing::info!("connected");
        self.ever_connected = true;
        self.failed_rev = None;
        self.send_failed = false;
        self.index_caught_up = false;
        self.own_revs.clear();
        self.conn = Some(connection);
        self.allowlist_retry_at = Instant::now();
        self.set_state("connected");
        self.flush_audit().await;
        let outcome = self.resync(server_rev, epoch).await;
        self.finish_resync(outcome)
    }

    fn finish_resync(&mut self, outcome: Result<()>) -> Result<()> {
        match outcome {
            Ok(()) => {
                self.synced_once = true;
                let _ = self.store.meta_set(keys::LAST_SYNC_MS, &now_ms().to_string());
                tracing::info!("initial sync done");
                Ok(())
            }
            Err(error) if is_fatal(&error) => Err(error),
            Err(error) => {
                self.warn_and_audit("sync failed", &error);
                Ok(())
            }
        }
    }

    fn on_disconnected(&mut self) {
        tracing::info!("disconnected");
        self.conn = None;
        self.set_state("offline");
    }

    fn on_connect_failed(&self, message: &str) -> Result<()> {
        if self.cfg.once && !self.ever_connected {
            return fatal(4, format!("server unreachable: {message}"));
        }
        tracing::warn!("cannot connect: {message}");
        Ok(())
    }

    async fn on_net(&mut self, event: Event) -> Result<()> {
        match event {
            Event::Connected(connection, server_rev, epoch) => self.on_connected(connection, server_rev, &epoch).await,
            Event::Disconnected => {
                self.on_disconnected();
                Ok(())
            }
            Event::ConnectFailed(message) => self.on_connect_failed(&message),
            Event::Server(message) => self.on_server(message).await,
        }
    }

    fn on_snapshot(&mut self, doc: &str, upto: i64, data: &str) -> Result<()> {
        if !self.files.contains_key(doc) {
            return Ok(());
        }
        match self.apply_remote_bytes(doc, Kind::Snapshot, data) {
            Ok(()) => mark_snapshot(self.docs.get_mut(doc).unwrap(), upto),
            Err(error) => warn_err(&error),
        }
        self.persist_doc(doc)?;
        self.schedule_reconcile(doc, RECONCILE_DEBOUNCE);
        Ok(())
    }

    async fn on_index_entry(&mut self, entry: &Entry) -> Result<()> {
        self.detect_config(std::slice::from_ref(entry));
        let new_doc = self
            .apply_entry(entry)
            .await
            .inspect_err(|_| self.entry_failed(entry))?;
        if let Some(rev) = entry.rev.filter(|_| self.index_caught_up) {
            self.bump_index_rev(rev)?;
        }
        if let Some(id) = new_doc {
            self.pull_doc(&id).await?;
            self.reconcile(&id).await?;
        }
        Ok(())
    }

    async fn apply_live_batch(&mut self) -> Result<()> {
        let entries = std::mem::take(&mut self.live_batch);
        self.guard_remote_deletes(&entries)?;
        for entry in &entries {
            match self.on_index_entry(entry).await {
                Err(error) if is_fatal(&error) => return Err(error),
                Err(error) => tracing::warn!("index entry failed: {error:#}"),
                Ok(()) => {}
            }
        }
        Ok(())
    }

    async fn on_server(&mut self, server_message: ServerMsg) -> Result<()> {
        match server_message {
            ServerMsg::Update { doc, seq, data } => self.on_update(&doc, seq, &data).await?,
            ServerMsg::Snapshot { doc, upto, data } => self.on_snapshot(&doc, upto, &data)?,
            // A delete waits for the next ones, so that the mass delete check sees them together.
            ServerMsg::IndexEntry { entry } if self.live_batch.is_empty() && !self.deletes_live(&entry) => {
                self.on_index_entry(&entry).await?
            }
            ServerMsg::IndexEntry { entry } => {
                self.live_batch.push(entry);
                self.live_due = Instant::now() + LIVE_DELETE_WAIT;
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
        self.store.meta_set(keys::INDEX_REV, "0")?;
        self.store.reset_file_revs()?;
        let tombstones: Vec<String> = self
            .files
            .values_mut()
            .filter_map(|record| {
                record.rev = 0;
                record.deleted.then(|| record.file.clone())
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
            .filter(|record| {
                !record.deleted && record.rev == 0 && !record.blob_pending && !self.files.is_pending_index(&record.file)
            })
            .map(|record| record.file.clone())
            .collect();
        for id in ids {
            let rec = self.files[&id].clone();
            if self.root.stat(&rec.path)?.is_none() {
                continue;
            }
            if !rec.ftype.is_doc() {
                self.upload_blob(&id).await?;
                continue;
            }
            self.load_doc(&id)?;
            let doc_state = self.docs.get_mut(&id).unwrap();
            if doc_state.has_cursor {
                doc_state.acked = empty_sv();
                doc_state.dirty = true;
                self.persist_doc(&id)?;
            }
            self.mark_index_pending(&id)?;
        }
        Ok(())
    }

    /// The index revision never passes a live entry that waits, so a restart pulls it again.
    fn bump_index_rev(&mut self, rev: i64) -> Result<()> {
        // The rev moves through an own change only when it reached the rev before it.
        let mut rev = rev.max(self.index_rev);
        while self.own_revs.contains(&(rev + 1)) {
            rev += 1;
        }
        let held = self.live_batch.iter().filter_map(|entry| entry.rev).min();
        let first = held.into_iter().chain(self.failed_rev).min();
        let rev = first.map_or(rev, |first| rev.min(first - 1));
        if rev > self.index_rev {
            self.index_rev = rev;
            self.store.meta_set(keys::INDEX_REV, &rev.to_string())?;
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
            .filter(|file_record| !file_record.deleted)
            .map(|file_record| file_record.file.clone())
    }

    fn save_rec(&self, id: &str) -> Result<()> {
        if let Some(file_record) = self.files.get(id) {
            self.store.put_file(&file_record.row())?;
        }
        Ok(())
    }

    fn schedule_reconcile(&mut self, id: &str, after: Duration) {
        self.files.sched(id, Instant::now() + after);
    }

    fn tag(&mut self, path: &str, content_hash: &str) {
        self.tags.insert(
            path.to_string(),
            Tag {
                hash: content_hash.to_string(),
                until: Instant::now() + TAG_TTL,
            },
        );
    }

    fn live_count(&self) -> usize {
        self.files.values().filter(|file_record| !file_record.deleted).count()
    }

    fn mass_guard(&self, count: usize, what: &str) -> Result<()> {
        let total = self.live_count().max(1);
        if self
            .settings
            .current
            .mass_delete
            .is_mass_delete(count as u64, total as u64)
        {
            if self.cfg.allow_mass_delete {
                tracing::warn!("mass delete of {count} files ({what}) allowed by --allow-mass-delete");
                return Ok(());
            }
            let message = format!("{what}: {count} of {total} files would be deleted");
            if confirm(&format!("{message}. Continue?"), self.cfg.interactive) {
                return Ok(());
            }
            return fatal(1, format!("{message}. Stopped. Use --allow-mass-delete to allow it."));
        }
        Ok(())
    }

    // ---------- documents ----------

    fn load_doc(&mut self, id: &str) -> Result<()> {
        if let Some(doc_state) = self.docs.get_mut(id) {
            doc_state.last_used = Instant::now();
            return Ok(());
        }
        let doc = new_doc_for_client(self.client_id);
        let row = self.store.doc(id)?;
        let mut doc_state = DocState {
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
        if let Some(file_record) = row {
            if !file_record.state.is_empty() {
                apply_update(&doc_state.doc, &file_record.state, REMOTE)
                    .map_err(|error| anyhow!("corrupt doc state: {error}"))?;
            }
            doc_state.acked = if file_record.acked.is_empty() {
                empty_sv()
            } else {
                file_record.acked
            };
            doc_state.seq = file_record.seq;
            doc_state.has_cursor = file_record.has_cursor;
            doc_state.snap_upto = file_record.snap_upto;
            doc_state.dirty = file_record.dirty;
        }
        self.docs.insert(id.to_string(), doc_state);
        Ok(())
    }

    fn persist_doc(&self, id: &str) -> Result<()> {
        if let Some(doc_state) = self.docs.get(id) {
            self.store.put_doc(
                id,
                &DocRow {
                    state: encode_full(&doc_state.doc),
                    seq: doc_state.seq,
                    acked: doc_state.acked.clone(),
                    snap_upto: doc_state.snap_upto,
                    dirty: doc_state.dirty,
                    has_cursor: doc_state.has_cursor,
                },
            )?;
        }
        Ok(())
    }

    fn apply_remote_bytes(&mut self, id: &str, kind: Kind, data_b64: &str) -> Result<()> {
        self.load_doc(id)?;
        let own = self.client_id;
        let doc_state = self.docs.get_mut(id).unwrap();
        let codec = &self.cfg.codec;
        let applied = b64d(data_b64).and_then(|raw| {
            let plain_bytes = codec
                .open(kind, id, &raw)
                .map_err(|error| anyhow!("cannot decrypt {id}: {error}"))?;
            apply_update(&doc_state.doc, &plain_bytes, REMOTE)
                .map_err(|error| anyhow!("bad update for {id}: {error}"))?;
            Ok(plain_bytes)
        });
        // A doc that cannot take the bytes is broken until a snapshot applies.
        let plain_bytes = applied.inspect_err(|_| doc_state.broken = true)?;
        if matches!(kind, Kind::Snapshot) {
            doc_state.broken = false;
        }
        let clients = update_clients(&plain_bytes);
        doc_state.acked = sv_advance_for(&doc_state.acked, &doc_state.doc, &clients, own);
        Ok(())
    }

    fn can_push(&self, id: &str) -> bool {
        self.conn.is_some()
            && self
                .files
                .get(id)
                .is_some_and(|file_record| file_record.rev > 0 && !file_record.deleted)
            && !self.files.is_pending_index(id)
    }

    async fn push_diff(&mut self, id: &str) -> Result<()> {
        if !self.can_push(id) {
            return Ok(());
        }
        self.load_doc(id)?;
        let (data, covered, ver) = {
            let doc_state = self.docs.get(id).unwrap();
            if !doc_state.dirty {
                return Ok(());
            }
            (
                encode_diff(&doc_state.doc, &doc_state.acked),
                doc_sv(&doc_state.doc),
                doc_state.ver,
            )
        };
        let sealed = b64e(&self.cfg.codec.seal(Kind::Update, id, &data));
        tracing::debug!(bytes = data.len(), "push update");
        let connection = self.conn.clone().unwrap();
        let reply = connection
            .request(|rid| ClientMsg::Push {
                id: rid,
                doc: id.to_string(),
                data: sealed,
            })
            .await
            .inspect_err(|_| self.send_failed = true)?;
        match reply {
            ServerMsg::Ack { seq, .. } => {
                let doc_state = self.docs.get_mut(id).unwrap();
                doc_state.acked = sv_merge(&doc_state.acked, &covered);
                if doc_state.ver == ver {
                    doc_state.dirty = false;
                }
                if let Some(seq) = seq
                    && seq == doc_state.seq + 1
                {
                    doc_state.seq = seq;
                }
                self.persist_doc(id)?;
                self.maybe_compact(id).await;
                Ok(())
            }
            ServerMsg::Error { message, .. } => {
                self.send_failed = true;
                bail!("push failed: {message}")
            }
            other => bail!("unexpected reply to push: {other:?}"),
        }
    }

    fn mark_dirty(&mut self, id: &str) {
        if let Some(doc_state) = self.docs.get_mut(id) {
            doc_state.ver += 1;
            doc_state.dirty = true;
        }
    }

    async fn on_update(&mut self, doc: &str, seq: i64, data: &str) -> Result<()> {
        if !self.files.contains_key(doc) {
            return Ok(());
        }
        self.load_doc(doc)?;
        if let Err(error) = self.apply_remote_bytes(doc, Kind::Update, data) {
            warn_err(&error);
            return Ok(());
        }
        let gap = {
            let doc_state = self.docs.get_mut(doc).unwrap();
            if seq == doc_state.seq + 1 {
                doc_state.seq = seq;
                doc_state.has_cursor = true;
                false
            } else {
                seq > doc_state.seq + 1
            }
        };
        self.persist_doc(doc)?;
        if gap {
            self.pull_doc(doc).await?;
        }
        self.schedule_reconcile(doc, RECONCILE_DEBOUNCE);
        self.maybe_compact(doc).await;
        Ok(())
    }

    async fn pull_doc(&mut self, id: &str) -> Result<()> {
        let Some(connection) = self.conn.clone() else {
            return Ok(());
        };
        self.load_doc(id)?;
        let after = self.docs[id].seq;
        let pulled = connection.pull(id, after).await?;
        self.apply_pull(id, pulled)
    }

    fn apply_pull(&mut self, id: &str, pulled: crate::transport::PullResult) -> Result<()> {
        if !self.files.contains_key(id) {
            return Ok(());
        }
        self.load_doc(id)?;
        let mut changed = false;
        if let Some((upto, data)) = &pulled.snapshot
            && self
                .apply_remote_bytes(id, Kind::Snapshot, data)
                .inspect_err(warn_err)
                .is_ok()
        {
            changed = true;
            let doc_state = self.docs.get_mut(id).unwrap();
            doc_state.snap_upto = *upto;
            doc_state.snap_at = Some(Instant::now());
        }
        let mut ups = pulled.updates;
        ups.sort_by_key(|update| update.0);
        for (_, data) in &ups {
            changed |= self
                .apply_remote_bytes(id, Kind::Update, data)
                .inspect_err(warn_err)
                .is_ok();
        }
        let doc_state = self.docs.get_mut(id).unwrap();
        if pulled.synced_seq < doc_state.seq {
            doc_state.acked = empty_sv();
            doc_state.dirty = true;
            doc_state.ver += 1;
        }
        if !doc_state.broken {
            doc_state.seq = pulled.synced_seq;
        }
        doc_state.has_cursor = true;
        self.persist_doc(id)?;
        let file_record = &self.files[id];
        if !file_record.deleted {
            if pulled.synced_seq == 0 && file_record.last_hash.is_none() {
                self.schedule_reconcile(id, NEW_DOC_DELAY);
            } else if changed || file_record.last_hash.is_none() {
                self.schedule_reconcile(id, Duration::ZERO);
            }
        }
        Ok(())
    }

    async fn maybe_compact(&mut self, id: &str) {
        let Some(connection) = self.conn.clone() else {
            return;
        };
        let Some(doc_state) = self.docs.get(id) else { return };
        if !doc_state.has_cursor || doc_state.dirty || doc_state.broken {
            return;
        }
        let since = doc_state.seq - doc_state.snap_upto;
        let aged = since >= COMPACT_AGED_MIN_CHANGES
            && doc_state.snap_at.is_none_or(|time| time.elapsed() >= COMPACT_AGED_AGE);
        if since < self.cfg.compact_after && !aged {
            return;
        }
        let upto = doc_state.seq;
        let data = b64e(&self.cfg.codec.seal(Kind::Snapshot, id, &encode_full(&doc_state.doc)));
        let reply = connection
            .request(|rid| ClientMsg::Snapshot {
                id: rid,
                doc: id.to_string(),
                upto,
                data,
            })
            .await;
        self.on_snapshot_reply(id, upto, reply);
    }

    fn on_snapshot_reply(&mut self, id: &str, upto: i64, reply: Result<ServerMsg>) {
        match reply {
            Ok(ServerMsg::Ack { .. }) => {
                if let Some(doc_state) = self.docs.get_mut(id) {
                    doc_state.snap_upto = upto;
                    doc_state.snap_at = Some(Instant::now());
                }
                let _ = self.persist_doc(id);
                debug_msg(format_args!("snapshot sent at {upto}"));
                let path = self.files.get(id).map(|file_record| file_record.path.clone());
                self.audit(
                    AuditKind::Compact,
                    Fields {
                        path,
                        doc: Some(id.to_string()),
                        upto: Some(upto),
                        ..Fields::default()
                    },
                );
            }
            Ok(unexpected_reply) => debug_msg(format_args!("snapshot not accepted: {unexpected_reply:?}")),
            Err(error) => debug_msg(format_args!("snapshot failed: {error:#}")),
        }
    }

    // ---------- resync ----------

    fn check_epoch(&mut self, server_rev: i64, epoch: &str) -> Result<()> {
        let stored_epoch = self.store.meta_get(keys::EPOCH)?;
        let epoch_changed = stored_epoch.as_deref().is_some_and(|entry| entry != epoch);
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
            self.store.meta_set(keys::EPOCH, epoch)?;
        }
        Ok(())
    }

    /// The index rev stays below a failed entry, so the next pull has it again.
    fn entry_failed(&mut self, entry: &Entry) {
        if let Some(rev) = entry.rev {
            self.failed_rev = Some(self.failed_rev.map_or(rev, |first| first.min(rev)));
        }
    }

    async fn apply_entries(&mut self, entries: &[Entry]) -> Result<()> {
        for entry in entries {
            match self.apply_entry(entry).await {
                Ok(_) => {}
                Err(error) if is_fatal(&error) => return Err(error),
                Err(error) => {
                    self.entry_failed(entry);
                    tracing::warn!("index entry failed: {error:#}");
                }
            }
        }
        Ok(())
    }

    async fn push_dirty_docs(&mut self) -> Result<()> {
        let dirty: Vec<String> = self.store.dirty_docs()?;
        for id in dirty {
            if self.files.get(&id).is_some_and(|file_record| !file_record.deleted)
                && let Err(error) = self.push_diff(&id).await
            {
                self.warn_and_audit("push failed", &error);
            }
        }
        Ok(())
    }

    async fn resync(&mut self, server_rev: i64, epoch: &str) -> Result<()> {
        let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        self.check_epoch(server_rev, epoch)?;
        let (rev, pulled) = connection.index_pull(self.index_rev).await?;
        // The pull has the newest entry of each file that waits.
        let mut entries = std::mem::take(&mut self.live_batch);
        entries.retain(|held| pulled.iter().all(|entry| entry.file != held.file));
        entries.extend(pulled);
        let first_allowlist = self.first_allowlist()?;
        self.detect_config(&entries);
        self.guard_remote_deletes(&entries)?;
        if self.first_run {
            self.first_run_check(&entries).await?;
        }
        self.apply_entries(&entries).await?;
        self.bump_index_rev(rev)?;
        self.index_caught_up = true;
        self.ready = true;
        if self.first_run {
            self.store.meta_set(keys::INITIALIZED, "1")?;
            self.first_run = false;
        }
        self.root_guard(true)?;
        self.audit_unpushed()?;
        self.queue_unknown_files().await?;
        self.send_pending_index().await?;
        self.flush_blob_uploads().await?;
        self.scan_once(true).await?;
        self.push_dirty_docs().await?;
        self.pull_all().await?;
        first_allowlist.map_or(Ok(()), |allowlist| self.store.meta_set(keys::ALLOWLIST, &allowlist))?;
        self.download_missing_blobs().await;
        if !self.action_done
            && let Some(todo) = self.cfg.action.clone()
        {
            self.run_action(todo).await?;
            self.action_done = true;
        }
        Ok(())
    }

    fn allowlist_value(&self) -> String {
        serde_json::json!(self.settings.current.allowlist).to_string()
    }

    fn allowlist_due(&self) -> bool {
        !matches!(self.store.meta_get(keys::ALLOWLIST), Ok(Some(stored)) if stored == self.allowlist_value())
    }

    /// The list to store after a first full read. Read it before the entries apply: a settings file
    /// among them can widen the list, which needs a second read.
    fn first_allowlist(&self) -> Result<Option<String>> {
        let first = self.index_rev == 0 && self.store.meta_get(keys::ALLOWLIST)?.is_none();
        Ok(first.then(|| self.allowlist_value()))
    }

    /// The index revision moves past entries that the allowlist excludes. A changed allowlist reads the whole index again.
    async fn pull_allowed(&mut self) -> Result<()> {
        if !self.allowlist_due() || Instant::now() < self.allowlist_retry_at {
            return Ok(());
        }
        let result = self.pull_newly_allowed().await;
        if result.is_err() {
            self.allowlist_retry_at = Instant::now() + PENDING_RETRY;
        }
        result
    }

    async fn pull_newly_allowed(&mut self) -> Result<()> {
        let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let allowlist = self.allowlist_value();
        let (rev, entries) = connection.index_pull(0).await?;
        self.guard_remote_deletes(&entries)?;
        self.apply_entries(&entries).await?;
        self.bump_index_rev(rev)?;
        self.pull_all().await?;
        // A doc pulled while its path was excluded is not on disk yet. A missing file is left to the scan.
        let stale: Vec<String> = self
            .files
            .values()
            .filter(|file_record| !file_record.deleted && file_record.ftype.is_doc())
            .filter(|file_record| file_record.last_hash.is_none() || !self.root.is_gone(&file_record.path))
            .map(|file_record| file_record.file.clone())
            .collect();
        for id in stale {
            self.schedule_reconcile(&id, Duration::ZERO);
        }
        self.store.meta_set(keys::ALLOWLIST, &allowlist)
    }

    fn audit_unpushed(&mut self) -> Result<()> {
        let unpushed = self.files.pending_index_count() + self.store.dirty_docs()?.len();
        if unpushed > 0 {
            self.audit(
                AuditKind::Resync,
                Fields {
                    message: Some(format!("{unpushed} unpushed files after reconnect")),
                    ..Fields::default()
                },
            );
        }
        Ok(())
    }

    async fn pull_all(&mut self) -> Result<()> {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|record| !record.deleted && record.ftype.is_doc())
            .map(|record| record.file.clone())
            .collect();
        for batch in ids.chunks(self.cfg.pull_batch) {
            let Some(connection) = self.conn.clone() else {
                bail!("offline")
            };
            let mut cursors = Vec::new();
            for id in batch {
                self.load_doc(id)?;
                cursors.push(self.docs[id].seq);
            }
            let futs = batch.iter().zip(cursors).map(|(id, after)| {
                let connection = connection.clone();
                let id = id.clone();
                async move { (id.clone(), connection.pull(&id, after).await) }
            });
            for (id, pulled) in futures_util::future::join_all(futs).await {
                match pulled {
                    Ok(result) => self.apply_pull(&id, result)?,
                    Err(error) => bail!("pull failed: {error:#}"),
                }
            }
            for id in self.files.due(Instant::now()) {
                self.files.unsched(&id);
                if let Err(error) = self.reconcile(&id).await {
                    tracing::warn!("reconcile failed: {error:#}");
                }
            }
        }
        Ok(())
    }

    fn guard_remote_deletes(&self, entries: &[Entry]) -> Result<()> {
        let n = entries.iter().filter(|entry| self.counts_as_delete(entry)).count();
        if n > 0 {
            self.mass_guard(n, "remote deletes")?;
        }
        Ok(())
    }

    /// True for a delete that waits, so that the mass delete check sees it with the next ones.
    fn deletes_live(&self, entry: &Entry) -> bool {
        entry.deleted
            && self.files.get(&entry.file).is_some_and(|file_record| {
                !file_record.deleted
                    && self.remote_delete_of(file_record, entry.rev.unwrap_or(0), false) == RemoteDelete::Remove
            })
    }

    fn counts_as_delete(&self, entry: &Entry) -> bool {
        self.deletes_live(entry)
            && self.files.get(&entry.file).is_some_and(|file_record| {
                // A file that cannot be read is not counted. The delete of it fails and runs again.
                let unsent = self.edited_locally(file_record).unwrap_or(true);
                self.remote_delete_of(file_record, entry.rev.unwrap_or(0), unsent) == RemoteDelete::Remove
            })
    }

    /// The decision for a delete of `old` at `rev`. The mass delete check counts with it, and the delete follows it.
    fn remote_delete_of(&self, old: &Rec, rev: i64, unsent: bool) -> RemoteDelete {
        remote_delete(RemoteDeleteInput {
            newer: rev > old.rev,
            synced: self.synced(&old.path),
            pending: self.files.is_pending_index(&old.file),
            known: old.last_hash.is_some(),
            unsent,
        })
    }

    /// Adds temporary records for the remote entries so that old copies can be recognized.
    fn insert_temp_records(&mut self, entries: &[Entry]) -> Vec<String> {
        let mut temp = Vec::new();
        for entry in entries {
            let (Ok(path), &EntryType::Known(ftype)) = (self.decode_meta(entry), &entry.kind) else {
                continue;
            };
            if self.files.contains_key(&entry.file)
                || !entry.deleted && (self.root.resolve(&path).is_err() || classify(&path, &self.rules).is_none())
            {
                continue;
            }
            temp.push(entry.file.clone());
            self.files.insert(
                entry.file.clone(),
                Rec {
                    file: entry.file.clone(),
                    ftype,
                    format: format_for(&path, ftype),
                    path,
                    path_key: entry.path_key.clone(),
                    blob: entry.blob.clone(),
                    deleted: entry.deleted,
                    rev: 0,
                    last_hash: None,
                    mtime_ms: 0,
                    size: 0,
                    synced_blob: None,
                    blob_pending: false,
                },
            );
        }
        temp
    }

    async fn count_first_sync(&mut self, local: &[String], remote: &HashMap<String, String>) -> FirstSyncCounts {
        let mut counts = FirstSyncCounts::default();
        for local_path in local
            .iter()
            .filter(|local_path| !remote.contains_key(&fold_path(local_path)))
        {
            let Some(classified) = self.classify_path(local_path) else {
                continue;
            };
            let found = self.old_copy(local_path, &classified).await;
            let path_key = self.path_key(local_path);
            if matches!(found, Ok(Some(OldCopy::Moved { .. }))) {
                counts.old += 1;
            } else if matches!(found, Ok(Some(OldCopy::Ask { .. }))) {
                counts.ask += 1;
            } else if self
                .files
                .values()
                .any(|file_record| file_record.deleted && file_record.path_key == path_key)
            {
                counts.different += 1;
            } else {
                counts.upload += 1;
            }
        }
        counts
    }

    async fn first_run_check(&mut self, entries: &[Entry]) -> Result<()> {
        let local: Vec<String> = self
            .list_root()?
            .into_iter()
            .filter(|remote_path| classify(remote_path, &self.rules).is_some())
            .collect();
        if local.is_empty() {
            return Ok(());
        }
        let mut remote: HashMap<String, String> = HashMap::new();
        for entry in entries
            .iter()
            .filter(|entry| !entry.deleted && matches!(entry.kind, EntryType::Known(_)))
        {
            if let Ok(remote_path) = self.decode_meta(entry) {
                remote.insert(fold_path(&remote_path), remote_path);
            }
        }
        let local_keys: HashSet<String> = local.iter().map(|remote_path| fold_path(remote_path)).collect();
        let temp = self.insert_temp_records(entries);
        let counts = self.count_first_sync(&local, &remote).await;
        for id in temp {
            self.files.remove(&id);
        }
        let both = local
            .iter()
            .filter(|remote_path| remote.contains_key(&fold_path(remote_path)))
            .count();
        let download = remote.keys().filter(|kid| !local_keys.contains(*kid)).count();
        print_first_sync(&counts, both, download);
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

    fn decode_meta(&self, entry: &Entry) -> Result<String> {
        let raw = b64d(&entry.meta)?;
        let plain = self
            .cfg
            .codec
            .open(Kind::Meta, &entry.file, &raw)
            .map_err(|x| anyhow!("{x}"))?;
        let val: serde_json::Value = serde_json::from_slice(&plain)?;
        let path = val
            .get("path")
            .and_then(|path| path.as_str())
            .ok_or_else(|| anyhow!("meta has no path"))?;
        normalize_path(path).map_err(|_| anyhow!("invalid path in meta"))
    }

    fn meta_for(&self, file_record: &Rec) -> String {
        let json = serde_json::json!({ "path": file_record.path }).to_string();
        b64e(&self.cfg.codec.seal(Kind::Meta, &file_record.file, json.as_bytes()))
    }

    /// Builds the record of a remote entry. Returns None when this device skips the entry.
    /// Returns the path of a remote entry when this device syncs it.
    fn remote_path(&self, entry: &Entry) -> Option<String> {
        let path = match self.decode_meta(entry) {
            Ok(found) => found,
            Err(error) => {
                warn_msg(format_args!("cannot read index entry {}: {error:#}", entry.file));
                return None;
            }
        };
        if entry.deleted {
            return Some(path);
        }
        if let Err(error) = self.root.resolve(&path) {
            warn_msg(format_args!("rejected remote path of {}: {error}", entry.file));
            debug_msg(format_args!("rejected remote path {path}"));
            return None;
        }
        if classify(&path, &self.rules).is_none() {
            debug_msg(format_args!("remote file {path} is not synced on this device"));
            return None;
        }
        Some(path)
    }

    fn parse_entry(&self, entry: &Entry, old: Option<&Rec>) -> Option<Rec> {
        let rev = entry.rev.unwrap_or(0);
        let path = self.remote_path(entry)?;
        let &EntryType::Known(ftype) = &entry.kind else {
            return None;
        };
        let file_record = Rec {
            file: entry.file.clone(),
            ftype,
            format: format_for(&path, ftype),
            path: path.clone(),
            path_key: entry.path_key.clone(),
            blob: entry.blob.clone(),
            deleted: entry.deleted,
            rev,
            last_hash: old.and_then(|old_record| old_record.last_hash.clone()),
            mtime_ms: old.map_or(0, |old_record| old_record.mtime_ms),
            size: old.map_or(0, |old_record| old_record.size),
            synced_blob: old.and_then(|old_record| old_record.synced_blob.clone()),
            blob_pending: old.is_some_and(|old_record| old_record.blob_pending),
        };
        Some(file_record)
    }

    /// The disk text can lack content of the doc, so the doc is merged into the file that stays, as in the plugin.
    fn write_doc_before_keep(&mut self, old_record: &Rec) -> Result<()> {
        if !old_record.ftype.is_doc() {
            return Ok(());
        }
        self.load_doc(&old_record.file)?;
        if !self.docs[&old_record.file].has_cursor {
            return Ok(());
        }
        let format = old_record.format.unwrap_or(Format::Text);
        let disk = self.root.read_if_present(&old_record.path)?;
        self.reconcile_disk(&old_record.file, old_record, format, disk)?;
        Ok(())
    }

    /// Applies what a changed remote entry means for the record it replaces.
    fn replace_previous(&mut self, old_record: &Rec, file_record: &mut Rec) -> Result<()> {
        if file_record.deleted {
            let unsent = self.edited_locally(old_record)?;
            if self.remote_delete_of(old_record, file_record.rev, unsent) == RemoteDelete::Keep {
                self.kept_after_delete.insert(old_record.path.clone());
                self.write_doc_before_keep(old_record)?;
            } else {
                self.remove_local(old_record)?;
            }
            self.drop_unsent(&old_record.file)?;
            file_record.last_hash = None;
            file_record.synced_blob = None;
        }
        if self.by_key.get(&old_record.path_key) == Some(&old_record.file) {
            self.by_key.remove(&old_record.path_key);
        }
        Ok(())
    }

    /// Applies the entry to the live record that it replaces. Returns true when it turned a doc into a blob, or back.
    async fn apply_to_previous(&mut self, old: Option<&Rec>, file_record: &mut Rec) -> Result<bool> {
        let Some(old_record) = old.filter(|old_record| !old_record.deleted) else {
            return Ok(false);
        };
        let converted = !file_record.deleted && old_record.ftype.is_doc() != file_record.ftype.is_doc();
        if converted {
            self.receive_conversion(old_record, file_record).await?;
        }
        if !file_record.deleted && old_record.path != file_record.path {
            self.rename_onto(old_record, &file_record.path).await?;
            self.prune_after(&old_record.path);
        }
        self.replace_previous(old_record, file_record)?;
        Ok(converted)
    }

    /// Returns the id of a doc that is new on this device and needs a pull.
    async fn apply_entry(&mut self, entry: &Entry) -> Result<Option<String>> {
        if let EntryType::Unknown(value) = &entry.kind {
            self.report_unknown("file type", &entry.file, value);
            return Ok(None);
        }
        if self.files.is_pending_index(&entry.file) {
            self.take_remote_blob(entry).await?;
            return Ok(None);
        }
        let rev = entry.rev.unwrap_or(0);
        let old = self.files.get(&entry.file).cloned();
        if old.as_ref().is_some_and(|old_record| rev <= old_record.rev) {
            return Ok(None);
        }
        let Some(mut file_record) = self.parse_entry(entry, old.as_ref()) else {
            return Ok(None);
        };
        let converted = match self.apply_to_previous(old.as_ref(), &mut file_record).await {
            Ok(converted) => converted,
            // The record keeps its old path, and the index rev stays below the entry, so the next pull retries.
            Err(error) if error.downcast_ref::<RenameFailed>().is_some() => {
                self.warn_and_audit("cannot rename file", &error);
                self.entry_failed(entry);
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        if file_record.deleted {
            self.store.del_conflicts_of(&file_record.file)?;
        }
        self.put_remote_rec(&file_record).await?;
        if file_record.deleted {
            return Ok(None);
        }
        if file_record.ftype.is_doc() {
            if converted || old.as_ref().is_none_or(|old_record| old_record.deleted) {
                return Ok(Some(file_record.file));
            }
        } else {
            self.on_remote_blob(&file_record.file).await?;
        }
        Ok(None)
    }

    /// Saves the record of a remote entry. A pending local file on the same path loses the collision.
    async fn put_remote_rec(&mut self, file_record: &Rec) -> Result<()> {
        let holder_id = if file_record.deleted {
            None
        } else {
            self.by_key
                .get(&file_record.path_key)
                .filter(|holder| **holder != file_record.file)
                .cloned()
        };
        self.files.insert(file_record.file.clone(), file_record.clone());
        if !file_record.deleted {
            self.by_key
                .insert(file_record.path_key.clone(), file_record.file.clone());
        }
        self.save_rec(&file_record.file)?;
        if let Some(holder) = holder_id
            && self
                .files
                .get(&holder)
                .is_some_and(|holder_record| !holder_record.deleted)
            && self.files.is_pending_index(&holder)
        {
            self.lose_collision(&holder, &file_record.file).await?;
        }
        Ok(())
    }

    /// An unsent rename keeps its path and takes the content that another device gave the attachment.
    async fn take_remote_blob(&mut self, entry: &Entry) -> Result<()> {
        let rev = entry.rev.unwrap_or(0);
        let Some(record) = self
            .files
            .get_mut(&entry.file)
            .filter(|record| record.ftype == FileType::Blob && !record.deleted && !entry.deleted && rev > record.rev)
        else {
            return Ok(());
        };
        if entry.blob.is_none() || entry.blob == record.blob {
            return Ok(());
        }
        record.blob = entry.blob.clone();
        record.rev = rev;
        self.save_rec(&entry.file)?;
        self.on_remote_blob(&entry.file).await
    }

    /// An error means that the file is there and cannot be read, so it must not be removed or replaced.
    fn edited_locally(&self, file_record: &Rec) -> Result<bool> {
        if self.root.is_gone(&file_record.path) {
            return Ok(false);
        }
        Ok(if file_record.ftype.is_doc() {
            self.docs
                .get(&file_record.file)
                .is_some_and(|doc_state| doc_state.dirty)
                || self.store.dirty_docs().is_ok_and(|ids| ids.contains(&file_record.file))
                || self
                    .root
                    .read_if_present(&file_record.path)
                    .context(CANNOT_READ)?
                    .is_some_and(|file_bytes| Some(sha256_hex(&file_bytes)) != file_record.last_hash)
        } else {
            file_record.blob_pending
                || Some(sha256_file(&self.root.resolve(&file_record.path)?).context(CANNOT_READ)?)
                    != file_record.last_hash
        })
    }

    fn remove_local(&mut self, file_record: &Rec) -> Result<()> {
        if !self.synced(&file_record.path) {
            return Ok(());
        }
        self.root.remove_file(&file_record.path)?;
        self.prune_after(&file_record.path);
        self.tags.remove(&file_record.path);
        Ok(())
    }

    fn prune_after(&mut self, path: &str) {
        let removed = self.root.prune_dirs(path, &|_| true);
        for dir in removed {
            let _ = self.store.del_dir(&dir);
        }
    }

    fn rename_local(&mut self, file_record: &Rec, to: &str) -> Result<()> {
        if self.root.stat(&file_record.path)?.is_some() {
            for dir in self.root.rename(&file_record.path, to).context(RenameFailed)? {
                let _ = self.store.add_dir(&dir);
            }
        }
        Ok(())
    }

    /// Renames for a remote change. Another file at `to` follows the rules for two files on one path first.
    async fn rename_onto(&mut self, old_record: &Rec, to: &str) -> Result<()> {
        let to_key = self.path_key(to);
        let target = to_key != old_record.path_key
            && self.root.stat(to)?.is_some()
            && self.root.stat(&old_record.path)?.is_some();
        let holder = self
            .by_key
            .get(&to_key)
            .and_then(|id| self.files.get(id))
            .filter(|holder| !holder.deleted && holder.file != old_record.file)
            .cloned();
        // A synced holder is not a clash: the server has one file per path, so its own entry moves or deletes it.
        let synced = holder
            .as_ref()
            .is_some_and(|holder| holder.rev > 0 && !self.files.is_pending_index(&holder.file));
        let same = target && self.same_bytes_or_content(old_record, to)?;
        let merged = if target && !same {
            self.merged_onto(old_record, to)?
        } else {
            None
        };
        match rename_change(RenameChangeInput {
            target,
            same,
            synced,
            merges: merged.is_some(),
        }) {
            RenameChange::Move => {}
            RenameChange::Replace => {
                self.root.remove_file(to)?;
                if let Some(holder) = holder {
                    self.drop_holder(&holder).await?;
                }
            }
            RenameChange::StepAside => {
                if let Some(holder) = holder {
                    let alt = self.unique_path(&holder.path);
                    self.rename_local(&holder, &alt)?;
                    self.set_path(&holder.file, &alt);
                    self.save_rec(&holder.file)?;
                }
            }
            RenameChange::Merge => {
                if let Some(holder) = holder {
                    self.drop_holder(&holder).await?;
                }
                self.rename_local(old_record, to)?;
                if let Some(merged) = merged {
                    self.root.write_atomic(to, merged.as_bytes())?;
                }
                return Ok(());
            }
            RenameChange::Aside => self.move_aside(old_record, to, holder.as_ref()).await?,
        }
        self.rename_local(old_record, to)
    }

    fn same_bytes_or_content(&self, old_record: &Rec, to: &str) -> Result<bool> {
        let theirs = self.root.read(&old_record.path)?;
        let mine = self.root.read(to)?;
        if theirs == mine {
            return Ok(true);
        }
        Ok(format_for(to, old_record.ftype)
            .zip(compared_text(&theirs).zip(compared_text(&mine)))
            .is_some_and(|(format, (theirs, mine))| content_equal(format, theirs, mine)))
    }

    /// The keys of both files, for data and config files. None when the two do not merge.
    fn merged_onto(&self, old_record: &Rec, to: &str) -> Result<Option<String>> {
        let Some(format) =
            format_for(to, old_record.ftype).filter(|_| matches!(old_record.ftype, FileType::Data | FileType::Config))
        else {
            return Ok(None);
        };
        let theirs = self.root.read(&old_record.path)?;
        let mine = self.root.read(to)?;
        let (Some(theirs), Some(mine)) = (compared_text(&theirs), compared_text(&mine)) else {
            return Ok(None);
        };
        Ok(if to == shared_plugins_path(&self.rules.config_dir) {
            merge_id_lists(theirs, mine)
        } else {
            merge_data(format, theirs, mine)
        })
    }

    async fn move_aside(&mut self, old_record: &Rec, to: &str, holder: Option<&Rec>) -> Result<()> {
        match holder {
            Some(holder) => {
                self.move_to_conflict_copy(holder, "same path as another file", Some(&old_record.file))
                    .await?;
                if holder.ftype != FileType::Blob {
                    self.store.add_conflict(&holder.file, &old_record.file, to)?;
                }
            }
            // A file that was never synced: the next scan uploads it under its new name.
            None => {
                let alt = self.unique_path(to);
                self.root.rename(to, &alt).context(RenameFailed)?;
                self.audit(
                    AuditKind::Conflict,
                    Fields {
                        path: Some(alt),
                        other: Some(old_record.file.clone()),
                        message: Some(format!("same path as another file, renamed from {to}")),
                        ..Fields::default()
                    },
                );
            }
        }
        Ok(())
    }

    async fn drop_holder(&mut self, holder: &Rec) -> Result<()> {
        if holder.rev > 0 {
            self.tombstone(&holder.file).await
        } else {
            self.forget(&holder.file)
        }
    }

    fn metadata_entry(&self, file_record: &Rec) -> Entry {
        Entry {
            file: file_record.file.clone(),
            kind: file_record.ftype.into(),
            path_key: file_record.path_key.clone(),
            meta: self.meta_for(file_record),
            blob: file_record.blob.clone(),
            deleted: file_record.deleted,
            rev: None,
        }
    }

    fn mark_index_pending(&mut self, id: &str) -> Result<()> {
        self.save_rec(id)?;
        self.store.add_pending(keys::PENDING_INDEX_PUT, id)?;
        self.files.set_pending_index(id, true);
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
        let Some(connection) = self.conn.clone() else {
            return Ok(());
        };
        let Some(file_record) = self.files.get(id).cloned() else {
            self.files.set_pending_index(id, false);
            self.store.del_pending(keys::PENDING_INDEX_PUT, id)?;
            return Ok(());
        };
        let entry = self.metadata_entry(&file_record);
        tracing::debug!(deleted = file_record.deleted, "push index entry");
        match connection
            .request(|rid| ClientMsg::IndexPut { id: rid, entry })
            .await
            .inspect_err(|_| self.send_failed = true)?
        {
            ServerMsg::Reject { file, .. } => self.lose_collision(id, &file).await,
            ServerMsg::Ack { rev, .. } => {
                let rev = rev.unwrap_or(0);
                if let Some(found_record) = self.files.get_mut(id) {
                    found_record.rev = found_record.rev.max(rev);
                }
                self.save_rec(id)?;
                self.own_revs.insert(rev);
                self.bump_index_rev(self.index_rev)?;
                self.files.set_pending_index(id, false);
                self.store.del_pending(keys::PENDING_INDEX_PUT, id)?;
                if self
                    .files
                    .get(id)
                    .is_some_and(|found_record| !found_record.deleted && found_record.ftype.is_doc())
                {
                    self.push_diff(id).await?;
                }
                Ok(())
            }
            ServerMsg::Error { message, .. } => {
                self.send_failed = true;
                bail!("index put failed: {message}")
            }
            other => bail!("unexpected reply to index_put: {other:?}"),
        }
    }

    async fn send_pending_index(&mut self) -> Result<()> {
        for id in self.store.pending(keys::PENDING_INDEX_PUT)? {
            if let Err(error) = self.send_index_put(&id).await {
                if error.downcast_ref::<Fatal>().is_some() {
                    return Err(error);
                }
                warn_err(&error);
            }
        }
        Ok(())
    }

    // ---------- audit ----------

    /// Queues an encrypted event for the shared audit log. A failure never blocks sync.
    fn audit(&mut self, kind: AuditKind, mut file: Fields) {
        file.app = Some(env!("CARGO_PKG_VERSION").to_string());
        self.audit_q.push((kind, audit::seal(&self.cfg.codec, file)));
        if self.audit_q.len() > AUDIT_QUEUE_LIMIT {
            let extra = self.audit_q.len() - AUDIT_QUEUE_LIMIT;
            self.audit_q.drain(..extra);
        }
    }

    fn warn_and_audit(&mut self, what: &str, error: &anyhow::Error) {
        tracing::warn!("{what}: {error:#}");
        self.audit_error(format!("{what}: {error:#}"));
    }

    fn report_unknown(&mut self, what: &str, id: &str, value: &str) {
        if let Some(message) = self.unknown.note(what, id, value) {
            self.audit_error(message);
        }
    }

    fn audit_error(&mut self, message: String) {
        self.audit(
            AuditKind::Error,
            Fields {
                message: Some(message),
                ..Fields::default()
            },
        );
    }

    async fn flush_audit(&mut self) {
        let Some(connection) = self.conn.clone() else {
            return;
        };
        while let Some((kind, payload)) = self.audit_q.first().cloned() {
            let reply = connection.request(|id| ClientMsg::AuditPut { id, kind, payload }).await;
            if reply.is_err() {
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
            let extra = if n > 1 { format!(" {n}") } else { String::new() };
            let name = format!(
                "{stem} (conflict {}{extra}){}",
                self.cfg.device_name,
                if ext.is_empty() {
                    String::new()
                } else {
                    format!(".{}", &base[base.len() - ext.len()..])
                }
            );
            let cand = if dir.is_empty() { name } else { format!("{dir}/{name}") };
            // A file without a record also takes a name.
            if !self.by_key.contains_key(&self.path_key(&cand)) && self.root.is_gone(&cand) {
                return cand;
            }
            n += 1;
        }
    }

    /// Moves a file on disk and in the index to `new_path`.
    async fn move_rec(&mut self, id: &str, new_path: &str) -> Result<()> {
        let Some(cur) = self.files.get(id).cloned() else {
            return Ok(());
        };
        self.rename_local(&cur, new_path)?;
        self.set_path(id, new_path);
        self.put_index(id).await
    }

    // ---------- local file events ----------

    async fn on_fs(&mut self, event: FsEvent) -> Result<()> {
        match event {
            FsEvent::Changed(path) => self.local_changed(&path).await,
            FsEvent::Removed(path) => {
                if let Some(id) = self.id_by_path(&path) {
                    self.park_delete(&id);
                } else {
                    for id in self.ids_under(&path) {
                        if self.root.is_gone(&self.files[&id].path) {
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
            .filter(|file_record| !file_record.deleted && file_record.path.starts_with(&prefix))
            .map(|file_record| file_record.file.clone())
            .collect()
    }

    fn park_delete(&mut self, id: &str) {
        let content_hash = self.files.get(id).and_then(|file_record| file_record.last_hash.clone());
        self.files.park(
            id,
            Parked {
                hash: content_hash,
                at: Instant::now(),
            },
        );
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
        let Some(file_record) = self.files.get(id).cloned() else {
            return Ok(());
        };
        if !self.synced(to) {
            if self.synced(&file_record.path) {
                self.local_deleted(id).await?;
            }
            return Ok(());
        }
        if !self.keeps_type(&file_record, to) {
            self.local_deleted(id).await?;
            return Box::pin(self.local_changed(to)).await;
        }
        if file_record.path == to {
            return Ok(());
        }
        if self
            .rec_by_path(to)
            .is_some_and(|holder_record| !holder_record.deleted && holder_record.file != id)
        {
            return Box::pin(self.local_changed(to)).await;
        }
        self.set_path(id, to);
        self.audit(
            AuditKind::Rename,
            Fields {
                path: Some(to.to_string()),
                doc: Some(id.to_string()),
                message: Some(format!("from {}", file_record.path)),
                ..Fields::default()
            },
        );
        self.put_index(id).await?;
        // The upload of the old path did not happen, and nothing else starts it before the next connect.
        if self.files[id].blob_pending && !self.files[id].ftype.is_doc() {
            Box::pin(self.send_pending_blob(id)).await?;
        }
        self.schedule_reconcile(id, Duration::ZERO);
        Ok(())
    }

    async fn local_changed(&mut self, path: &str) -> Result<()> {
        if is_settings_path(path) {
            self.reload_settings();
        }
        let Some(file_stat) = self.root.stat(path)? else {
            return Ok(());
        };
        let Some(classified) = classify_sized(path, file_stat.size, &self.rules) else {
            return Ok(());
        };
        if !self.ready || self.root.is_ignored(path, false) {
            return Ok(());
        }
        if let Some(tag) = self.tags.get(path)
            && tag.until > Instant::now()
            && let Ok(file_bytes) = self.root.read(path)
            && sha256_hex(&file_bytes) == tag.hash
        {
            return Ok(());
        }
        if let Some(id) = self.id_by_path(path) {
            return self.reconcile(&id).await;
        }
        if self.try_rename_from_parked(path).await? {
            return Ok(());
        }
        if let Some(id) = self.vanished_match(path, &file_stat) {
            return self.rename_rec(&id, path).await;
        }
        self.create_local(path, classified, file_stat).await
    }

    async fn try_rename_from_parked(&mut self, path: &str) -> Result<bool> {
        if self.files.parked().next().is_none() {
            return Ok(false);
        }
        let Ok(abs) = self.root.resolve(path) else {
            return Ok(false);
        };
        let Ok(content_hash) = sha256_file(&abs) else {
            return Ok(false);
        };
        let found = self
            .files
            .parked()
            .filter(|(id, entry)| {
                entry.hash.as_deref() == Some(content_hash.as_str())
                    && self
                        .files
                        .get(id)
                        .is_some_and(|file_record| self.keeps_type(file_record, path))
            })
            .min_by_key(|(_, entry)| entry.at)
            .map(|(id, _)| id.clone());
        if let Some(id) = found {
            self.files.unpark(&id);
            self.rename_rec(&id, path).await?;
            return Ok(true);
        }
        Ok(false)
    }

    /// A tracked file of the same type and size that is gone from disk, with the same content as `path`.
    fn vanished_match(&self, path: &str, file_stat: &Stat) -> Option<String> {
        let mut hash: Option<Option<String>> = None;
        for file_record in self.files.values() {
            if file_record.deleted
                || !self.keeps_type(file_record, path)
                || file_record.size != file_stat.size
                || file_record.path == path
                || file_record.last_hash.is_none()
            {
                continue;
            }
            if !self.root.is_gone(&file_record.path) {
                continue;
            }
            let fresh_hash =
                hash.get_or_insert_with(|| self.root.resolve(path).ok().and_then(|abs| sha256_file(&abs).ok()));
            if fresh_hash
                .as_ref()
                .is_some_and(|fresh_hash| Some(fresh_hash) == file_record.last_hash.as_ref())
            {
                return Some(file_record.file.clone());
            }
        }
        None
    }

    async fn local_deleted(&mut self, id: &str) -> Result<()> {
        let Some(file_record) = self.files.get(id) else {
            return Ok(());
        };
        if file_record.deleted {
            return Ok(());
        }
        let path = file_record.path.clone();
        self.audit(
            AuditKind::Delete,
            Fields {
                path: Some(path),
                doc: Some(id.to_string()),
                message: Some("local".into()),
                origin: Some(Origin::Local),
                ..Fields::default()
            },
        );
        self.tombstone(id).await
    }

    /// Forgets the edits of a deleted note. They are never sent.
    fn drop_unsent(&mut self, id: &str) -> Result<()> {
        if let Some(doc_state) = self.docs.get_mut(id) {
            doc_state.dirty = false;
        }
        if let Some(mut row) = self.store.doc(id)?
            && row.dirty
        {
            row.dirty = false;
            self.store.put_doc(id, &row)?;
        }
        Ok(())
    }

    /// Marks the file deleted and sends the delete to the server.
    async fn tombstone(&mut self, id: &str) -> Result<()> {
        let Some(file_record) = self.files.get_mut(id) else {
            return Ok(());
        };
        file_record.deleted = true;
        file_record.last_hash = None;
        file_record.synced_blob = None;
        let path_key = file_record.path_key.clone();
        self.store.del_conflicts_of(id)?;
        self.drop_unsent(id)?;
        if self.by_key.get(&path_key) == Some(&id.to_string()) {
            self.by_key.remove(&path_key);
        }
        self.put_index(id).await
    }

    fn old_copy_candidates(&self, path: &str, classified: &Classified, file_stat: &Stat) -> Vec<Rec> {
        let path_key = self.path_key(path);
        let name = base_of(path);
        let enrolled_ms = self.enrolled_ms;
        let cands: Vec<Rec> = self
            .files
            .values()
            .filter(|file_record| file_record.ftype == classified.ftype)
            .filter(|file_record| {
                if file_record.deleted {
                    let since = if file_record.mtime_ms > 0 {
                        Some(file_record.mtime_ms)
                    } else {
                        enrolled_ms
                    };
                    since.is_none_or(|time| file_stat.mtime_ms <= time) && file_record.path_key == path_key
                } else {
                    file_record.path != path
                        && (file_record.ftype.is_doc() || base_of(&file_record.path) == name)
                        && self.root.is_gone(&file_record.path)
                }
            })
            .cloned()
            .collect();
        cands
    }

    async fn candidate_matches(
        &mut self,
        file_record: &Rec,
        classified: &Classified,
        format: Format,
        disk: &str,
        plain: &str,
    ) -> Result<bool> {
        if !classified.ftype.is_doc() {
            return Ok(self.remote_blob_plain_matches(file_record, plain).await == Some(true));
        }
        self.load_doc(&file_record.file)?;
        if !self.docs[&file_record.file].has_cursor {
            self.pull_doc(&file_record.file).await?;
        }
        let doc_state = &self.docs[&file_record.file];
        Ok(doc_state.has_cursor && content_equal(format, &render_file(&doc_state.doc, format, Some(disk)), disk))
    }

    /// A local file with no live record that is an old copy of a file deleted or moved on the server.
    async fn old_copy(&mut self, path: &str, classified: &Classified) -> Result<Option<OldCopy>> {
        let Some(file_stat) = self.root.stat(path)? else {
            return Ok(None);
        };
        if file_stat.size == 0 {
            return Ok(None);
        }
        let mut cands = self.old_copy_candidates(path, classified, &file_stat);
        if cands.is_empty() {
            return Ok(None);
        }
        cands.sort_by_key(|file_record| file_record.deleted);
        let format = classified.format.unwrap_or(Format::Text);
        let (disk, plain) = if classified.ftype.is_doc() {
            match String::from_utf8(self.root.read(path)?) {
                Ok(disk_text) => (disk_text, String::new()),
                Err(_) => return Ok(None),
            }
        } else {
            (String::new(), sha256_file(&self.root.resolve(path)?)?)
        };
        for file_record in cands {
            let same = self
                .candidate_matches(&file_record, classified, format, &disk, &plain)
                .await?;
            if same {
                return Ok(Some(if file_record.deleted {
                    OldCopy::Ask { file: file_record.file }
                } else {
                    OldCopy::Moved {
                        file: file_record.file,
                        to: file_record.path,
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
                warn_msg(format_args!(
                    "file may be an old copy of a file deleted on the server, left alone and not uploaded"
                ));
                debug_msg(format_args!("old copy pending: {path}"));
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

    async fn create_local(&mut self, path: &str, classified: Classified, file_stat: Stat) -> Result<()> {
        let kept = self.kept_after_delete.remove(path);
        let old = if kept {
            None
        } else {
            self.old_copy(path, &classified).await?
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
            return self.remove_old_copy(path, file, message);
        }
        self.register_local(path, classified, file_stat).await
    }

    fn remove_old_copy(&mut self, path: &str, file: String, message: String) -> Result<()> {
        tracing::info!("old copy of a file deleted or moved on the server, removed here");
        tracing::debug!(%path, "{message}");
        self.root.remove_file(path)?;
        self.tags.remove(path);
        self.store.del_old_copy(path)?;
        self.audit(
            AuditKind::Delete,
            Fields {
                path: Some(path.to_string()),
                doc: Some(file),
                message: Some(message),
                ..Fields::default()
            },
        );
        Ok(())
    }

    /// Creates the record of a new local file and sends it to the server.
    async fn register_local(&mut self, path: &str, classified: Classified, file_stat: Stat) -> Result<()> {
        self.store.del_old_copy(path)?;
        let id = new_file_id();
        let path_key = self.path_key(path);
        let file_record = new_local_rec(&id, path, &classified, &file_stat, path_key.clone());
        if classified.ftype.is_doc() {
            return self.register_doc(path, &classified, file_record, path_key).await;
        }
        self.files.insert(id.clone(), file_record);
        self.by_key.insert(path_key, id.clone());
        self.save_rec(&id)?;
        self.upload_blob(&id).await
    }

    async fn register_doc(
        &mut self,
        path: &str,
        classified: &Classified,
        mut file_record: Rec,
        path_key: String,
    ) -> Result<()> {
        let id = file_record.file.clone();
        let file_bytes = self.root.read(path)?;
        let Ok(raw) = String::from_utf8(file_bytes.clone()) else {
            warn_msg(format_args!("file is not valid UTF-8, not synced"));
            debug_msg(format_args!("not utf-8: {path}"));
            return Ok(());
        };
        let doc = new_doc_for_client(self.client_id);
        if !apply_file(&doc, classified.format.unwrap_or(Format::Text), &raw, LOCAL) {
            warn_msg(format_args!("file does not parse, not synced yet"));
            debug_msg(format_args!("parse failed: {path}"));
            return Ok(());
        }
        file_record.last_hash = Some(sha256_hex(&file_bytes));
        self.files.insert(id.clone(), file_record);
        self.by_key.insert(path_key, id.clone());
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
        self.save_rec(&id)?;
        self.save_base(&id, &raw)?;
        self.put_index(&id).await
    }

    // ---------- scan ----------

    pub async fn scan(&mut self) -> Result<()> {
        self.scan_once(false).await
    }

    /// A folder that cannot be read stops the sync, so its files do not look deleted.
    fn list_root(&self) -> Result<Vec<String>> {
        self.root
            .list()
            .or_else(|error| fatal(1, format!("cannot read the folder: {error}")))
    }

    /// Lists the folder. Stops the sync when the folder is missing, or when `check_empty` is set and the folder
    /// is empty while files are known.
    fn root_guard(&self, check_empty: bool) -> Result<Vec<String>> {
        if !self.root.path.is_dir() {
            return fatal(1, "folder is missing. Is the drive mounted?");
        }
        let paths = self.list_root()?;
        if !check_empty || !paths.is_empty() || self.cfg.allow_mass_delete {
            return Ok(paths);
        }
        let known = self
            .files
            .values()
            .filter(|file_record| !file_record.deleted && file_record.last_hash.is_some())
            .count();
        if known > 0 {
            return fatal(
                1,
                format!(
                    "folder is empty but {known} files are known. Refusing to continue. Use --allow-mass-delete if this is intended."
                ),
            );
        }
        Ok(paths)
    }

    /// Reconciles the known files. Returns the paths seen and the files that have no record yet.
    async fn scan_paths(&mut self, paths: &[String]) -> (HashSet<String>, Vec<FreshFile>) {
        let mut seen: HashSet<String> = HashSet::new();
        let mut fresh: Vec<FreshFile> = Vec::new();
        for path in paths {
            let Ok(Some(file_stat)) = self.root.stat(path) else {
                continue;
            };
            let Some(classified) = classify_sized(path, file_stat.size, &self.rules) else {
                continue;
            };
            seen.insert(path.clone());
            let Some(id) = self.id_by_path(path) else {
                fresh.push((path.clone(), classified, file_stat));
                continue;
            };
            let file_record = &self.files[&id];
            let known = if file_record.ftype.is_doc() {
                file_record.last_hash.is_some()
            } else {
                file_record.last_hash.is_some() && file_record.synced_blob.is_some()
            };
            if known && file_record.mtime_ms == file_stat.mtime_ms && file_record.size == file_stat.size {
                continue;
            }
            if let Err(error) = self.reconcile(&id).await {
                warn_err(&error);
            }
        }
        (seen, fresh)
    }

    /// Pairs missing files with fresh files of the same content. Those are renames.
    async fn match_renames(
        &mut self,
        missing: Vec<String>,
        fresh: Vec<FreshFile>,
    ) -> Result<(Vec<String>, Vec<FreshFile>)> {
        if missing.is_empty() || fresh.is_empty() {
            return Ok((missing, fresh));
        }
        let mut remaining_fresh = Vec::new();
        let mut by_hash: HashMap<String, Vec<String>> = HashMap::new();
        for id in &missing {
            if let Some(content_hash) = &self.files[id].last_hash {
                by_hash.entry(content_hash.clone()).or_default().push(id.clone());
            }
        }
        let mut renamed: HashSet<String> = HashSet::new();
        for (path, classified, file_stat) in fresh {
            let content_hash = self.root.resolve(&path).ok().and_then(|abs| sha256_file(&abs).ok());
            let hit = content_hash.and_then(|content_hash| {
                by_hash.get_mut(&content_hash).and_then(|value| {
                    value
                        .iter()
                        .position(|id| self.keeps_type(&self.files[id], &path))
                        .map(|pos| value.remove(pos))
                })
            });
            match hit {
                Some(id) => {
                    renamed.insert(id.clone());
                    self.rename_rec(&id, &path).await?;
                }
                None => remaining_fresh.push((path, classified, file_stat)),
            }
        }
        let missing_left = missing.into_iter().filter(|id| !renamed.contains(id)).collect();
        Ok((missing_left, remaining_fresh))
    }

    async fn scan_once(&mut self, startup: bool) -> Result<()> {
        self.root.reload_ignore();
        self.reload_settings();
        let paths = self.root_guard(startup)?;
        let (seen, fresh) = self.scan_paths(&paths).await;
        let missing: Vec<String> = self
            .files
            .values()
            .filter(|file_record| {
                !file_record.deleted
                    && file_record.last_hash.is_some()
                    && !seen.contains(&file_record.path)
                    && self.root.is_gone(&file_record.path)
                    && self.synced(&file_record.path)
            })
            .map(|file_record| file_record.file.clone())
            .collect();
        let (missing_left, fresh) = self.match_renames(missing, fresh).await?;
        if !missing_left.is_empty() {
            self.mass_guard(missing_left.len(), "local deletes")?;
        }
        for id in missing_left {
            self.local_deleted(&id).await?;
        }
        self.create_fresh(fresh).await?;
        self.last_scan_ver += 1;
        Ok(())
    }

    async fn create_fresh(&mut self, fresh: Vec<FreshFile>) -> Result<()> {
        for (path, classified, file_stat) in fresh {
            if let Err(error) = self.create_local(&path, classified, file_stat).await {
                if is_fatal(&error) {
                    return Err(error);
                }
                warn_msg(format_args!("cannot add file: {error:#}"));
                debug_msg(format_args!("create failed: {path}"));
            }
        }
        Ok(())
    }

    // ---------- reconcile disk <-> CRDT ----------

    /// Merges a changed file into the doc. Returns None when the file is not valid.
    fn apply_disk_edit(&mut self, id: &str, file_record: &Rec, format: Format, disk: &str) -> Option<bool> {
        let doc_state = self.docs.get_mut(id).unwrap();
        let mut valid = true;
        let local_edit = detect_change(&doc_state.doc, || {
            valid = apply_file(&doc_state.doc, format, disk, LOCAL)
        });
        if valid {
            self.files.set_valid(id);
            return Some(local_edit);
        }
        self.report_invalid(id, &file_record.path);
        None
    }

    fn report_invalid(&mut self, id: &str, path: &str) {
        if self.files.set_invalid(id) {
            tracing::warn!(path = %path, "file is not valid, not synced until it is");
        }
    }

    fn write_rendered(&mut self, path: &str, rendered: &str) -> Result<String> {
        let content_hash = sha256_hex(rendered.as_bytes());
        self.tag(path, &content_hash);
        let created = self.root.write_atomic(path, rendered.as_bytes())?;
        for dir in created {
            self.store.add_dir(&dir)?;
        }
        Ok(content_hash)
    }

    fn reconcile_pass(
        &mut self,
        id: &str,
        file_record: &Rec,
        format: Format,
        disk_bytes: &mut Option<Vec<u8>>,
        earlier: Option<&Earlier>,
    ) -> Result<Pass> {
        let disk = match disk_bytes.as_deref().map(std::str::from_utf8).transpose() {
            Ok(disk_text) => disk_text.map(str::to_string),
            Err(_) => {
                tracing::warn!("file is not valid UTF-8, left alone");
                return Ok(Pass::Skip);
            }
        };
        let disk_hash = disk_bytes.as_ref().map(|file_bytes| sha256_hex(file_bytes));
        let mut local_edit = earlier.is_some_and(|earlier| earlier.local_edit);
        let edit = match &disk {
            Some(disk_text) => self.with_remote_changes(id, file_record, format, disk_text, earlier)?,
            None => None,
        };
        if let Some(edit) = edit {
            match self.apply_disk_edit(id, file_record, format, &edit) {
                Some(edited) => local_edit |= edited,
                None => return Ok(Pass::Skip),
            }
        }
        let rendered = render_file(&self.docs[id].doc, format, disk.as_deref());
        let mut new_hash = disk_hash.clone();
        let unchanged = disk
            .as_ref()
            .is_some_and(|disk_text| *disk_text == rendered || content_equal(format, &rendered, disk_text));
        if !unchanged {
            if let Some(content_hash) = &disk_hash {
                let now = self.root.read(&file_record.path).ok();
                if now.as_deref().map(sha256_hex).as_ref() != Some(content_hash) {
                    let attempts = earlier.map_or(1, |earlier| earlier.attempts + 1);
                    if attempts < 4 {
                        *disk_bytes = now;
                        let read = disk.clone().unwrap_or_default();
                        return Ok(Pass::Retry(Earlier {
                            read,
                            local_edit,
                            attempts,
                        }));
                    }
                    // The doc holds edits that are not on disk. The next try starts from the stored doc.
                    self.docs.remove(id);
                    self.schedule_reconcile(id, UNSETTLED_RECONCILE);
                    return Ok(Pass::Skip);
                }
            }
            new_hash = Some(self.write_rendered(&file_record.path, &rendered)?);
        }
        let file_stat = self.root.stat(&file_record.path)?;
        self.save_base(id, disk.as_deref().filter(|_| unchanged).unwrap_or(&rendered))?;
        if let Some(stored) = self.files.get_mut(id) {
            stored.last_hash = new_hash;
            stored.set_stat(file_stat);
        }
        if local_edit {
            self.mark_dirty(id);
        }
        self.save_rec(id)?;
        self.persist_doc(id)?;
        Ok(Pass::Done)
    }

    /// The disk edit, plus what the doc got since the file was last written or read. None without a disk edit.
    fn with_remote_changes(
        &self,
        id: &str,
        file_record: &Rec,
        format: Format,
        disk: &str,
        earlier: Option<&Earlier>,
    ) -> Result<Option<String>> {
        if let Some(Earlier { read, .. }) = earlier {
            let remote = render_file(&self.docs[id].doc, format, Some(read));
            let merged = merge_changed_during_write(format, read, disk, &remote);
            // A merge that does not parse is dropped, as in the plugin, and the disk text counts.
            let valid = apply_file(&new_doc(), format, &merged, LOCAL);
            return Ok(Some(if valid { merged } else { disk.to_string() }));
        }
        let saved = [file_record.last_hash.as_deref(), self.files[id].last_hash.as_deref()];
        if !is_disk_edit(disk, &saved) {
            return Ok(None);
        }
        let base = self.store.meta_get(&base_key(id))?;
        let remote = render_file(&self.docs[id].doc, format, Some(base.as_deref().unwrap_or(disk)));
        Ok(merge_disk_edit(format, base.as_deref(), &saved, disk, &remote))
    }

    /// Keeps the text that the file and the doc last agreed on.
    fn save_base(&self, id: &str, content: &str) -> Result<()> {
        if self.files.get(id).is_some_and(|record| {
            record.ftype == FileType::Note || matches!(record.format, Some(Format::Json | Format::Yaml))
        }) {
            self.store.meta_set(&base_key(id), content)?;
        }
        Ok(())
    }

    /// True when the doc has content and the file holds other content.
    fn differs_from_doc(&self, id: &str, format: Format, file_bytes: &[u8]) -> bool {
        let Ok(disk) = std::str::from_utf8(file_bytes) else {
            return false;
        };
        let remote = render_file(&self.docs[id].doc, format, Some(disk));
        !remote.is_empty() && !content_equal(format, &remote, disk)
    }

    /// A file that this device never synced does not replace the content of the server.
    async fn move_disk_aside(&mut self, file_record: &Rec) -> Result<()> {
        self.move_to_conflict_copy(file_record, "file differs from the synced file", None)
            .await
    }

    /// Moves the file of `rec` to a free conflict name and logs why. Without `other`, the copy syncs as a new
    /// file. With `other`, the record moves to the copy, because that file takes its path.
    async fn move_to_conflict_copy(&mut self, file_record: &Rec, why: &str, other: Option<&str>) -> Result<()> {
        let alt = self.unique_path(&file_record.path);
        info_msg(format_args!("{why}, keeping both"));
        debug_msg(format_args!("conflict rename {} to {alt}", file_record.path));
        self.audit(
            AuditKind::Conflict,
            Fields {
                path: Some(alt.clone()),
                doc: Some(file_record.file.clone()),
                other: other.map(str::to_string),
                message: Some(format!("{why}, renamed from {}", file_record.path)),
                ..Fields::default()
            },
        );
        if other.is_some() {
            return Box::pin(self.move_rec(&file_record.file, &alt)).await;
        }
        Box::pin(self.keep_copy(file_record, &alt)).await
    }

    pub async fn reconcile(&mut self, id: &str) -> Result<()> {
        let Some(file_record) = self.files.get(id).cloned() else {
            return Ok(());
        };
        if file_record.deleted || self.files.is_held(id) || !self.synced(&file_record.path) {
            return Ok(());
        }
        if !file_record.ftype.is_doc() {
            return Box::pin(self.reconcile_blob(id)).await;
        }
        self.load_doc(id)?;
        let format = file_record.format.unwrap_or(Format::Text);
        let has_cursor = self.docs[id].has_cursor;
        let mut disk_bytes = self.root.read_if_present(&file_record.path).context(CANNOT_READ)?;
        if disk_bytes.is_none() {
            if file_record.last_hash.is_some() {
                return Box::pin(self.local_deleted(id)).await;
            }
            if !has_cursor {
                return Ok(());
            }
        } else if !has_cursor {
            return Ok(());
        }
        if file_record.last_hash.is_none()
            && let Some(file_bytes) = &disk_bytes
            && self.differs_from_doc(id, format, file_bytes)
        {
            if file_record.path == shared_plugins_path(&self.rules.config_dir) {
                return self.adopt_shared_plugins(&file_record).await;
            }
            Box::pin(self.move_disk_aside(&file_record)).await?;
            disk_bytes = None;
        }
        let edited = file_record.last_hash.is_some()
            && disk_bytes.as_ref().map(|file_bytes| sha256_hex(file_bytes)) != file_record.last_hash;
        if !self.reconcile_disk(id, &file_record, format, disk_bytes)? {
            return Ok(());
        }
        if is_settings_path(&file_record.path) {
            self.reload_settings();
        }
        if edited && let Some(classified) = self.conversion(&file_record) {
            return Box::pin(self.convert_type(id, classified)).await;
        }
        self.push_diff(id).await
    }

    /// Runs passes until the disk and the doc agree, from the bytes that were read. False when the file stays as it is.
    fn reconcile_disk(
        &mut self,
        id: &str,
        file_record: &Rec,
        format: Format,
        mut disk_bytes: Option<Vec<u8>>,
    ) -> Result<bool> {
        let mut earlier = None;
        loop {
            match self.reconcile_pass(id, file_record, format, &mut disk_bytes, earlier.as_ref())? {
                Pass::Retry(next) => earlier = Some(next),
                Pass::Skip => return Ok(false),
                Pass::Done => return Ok(true),
            }
        }
    }

    /// Merges the unsynced list of shared plugins on disk into the doc, then reconciles again.
    async fn adopt_shared_plugins(&mut self, file_record: &Rec) -> Result<()> {
        let id = &file_record.file;
        self.merge_into_disk(file_record)?;
        // Still no hash: the file is not valid, so it stays as it is.
        if self.files[id].last_hash.is_none() {
            self.report_invalid(id, &file_record.path);
            return Ok(());
        }
        Box::pin(self.reconcile(id)).await
    }

    // ---------- type conversion ----------

    /// The type that a local edit gives the file, when it differs from the current one.
    fn conversion(&self, file_record: &Rec) -> Option<Classified> {
        self.classify_path(&file_record.path)
            .filter(|classified| converts_to(file_record.ftype, classified.ftype))
    }

    /// True when a rename to `to` keeps the type of the file. A rename is not an edit.
    fn keeps_type(&self, file_record: &Rec, to: &str) -> bool {
        classify(to, &self.rules).is_some_and(|new| {
            new.ftype == file_record.ftype
                || classify(&file_record.path, &self.rules).is_some_and(|old| old.ftype == new.ftype)
        })
    }

    fn set_type(&mut self, id: &str, classified: &Classified) {
        if let Some(file_record) = self.files.get_mut(id) {
            file_record.ftype = classified.ftype;
            file_record.format = classified.format;
            file_record.blob = None;
            file_record.synced_blob = None;
        }
    }

    /// Changes the type of a file after a local edit. The file keeps its ID.
    async fn convert_type(&mut self, id: &str, classified: Classified) -> Result<()> {
        let from = self.files[id].ftype;
        tracing::debug!(from = from.as_str(), to = classified.ftype.as_str(), "convert file");
        if !classified.ftype.is_doc() {
            return self.convert_to_blob(id, &classified).await;
        }
        if !from.is_doc() {
            return self.convert_from_blob(id, &classified).await;
        }
        self.set_type(id, &classified);
        self.put_index(id).await
    }

    /// Uploads the blob. The index entry with the new type follows the upload.
    async fn convert_to_blob(&mut self, id: &str, classified: &Classified) -> Result<()> {
        self.drop_doc(id)?;
        self.set_type(id, classified);
        if let Some(file_record) = self.files.get_mut(id) {
            file_record.blob_pending = true;
        }
        self.save_rec(id)?;
        self.store.add_pending(keys::PENDING_BLOB_UP, id)?;
        self.upload_blob(id).await
    }

    /// Puts the file into the doc that the server has for this ID. Without a connection, the next scan tries again.
    async fn convert_from_blob(&mut self, id: &str, classified: &Classified) -> Result<()> {
        if self.conn.is_none() {
            return Ok(());
        }
        self.drop_doc(id)?;
        self.pull_doc(id).await?;
        self.files.unsched(id);
        let path = self.files[id].path.clone();
        let file_bytes = self.root.read(&path)?;
        let format = classified.format.unwrap_or(Format::Text);
        let valid =
            std::str::from_utf8(&file_bytes).is_ok_and(|disk| apply_file(&self.docs[id].doc, format, disk, LOCAL));
        if !valid {
            self.drop_doc(id)?;
            return self.upload_blob(id).await;
        }
        let file_stat = self.root.stat(&path)?;
        self.set_type(id, classified);
        self.save_base(id, &String::from_utf8_lossy(&file_bytes))?;
        if let Some(stored) = self.files.get_mut(id) {
            stored.last_hash = Some(sha256_hex(&file_bytes));
            stored.set_stat(file_stat);
        }
        self.save_rec(id)?;
        self.mark_dirty(id);
        self.persist_doc(id)?;
        self.push_diff(id).await?;
        self.put_index(id).await
    }

    /// Prepares the record of an entry that turned a doc into a blob, or back. A local edit stays as a conflict copy.
    async fn receive_conversion(&mut self, old_record: &Rec, file_record: &mut Rec) -> Result<()> {
        let edited = self.edited_locally(old_record)?;
        self.drop_doc(&old_record.file)?;
        self.store.del_pending(keys::PENDING_BLOB_UP, &old_record.file)?;
        file_record.last_hash = None;
        file_record.synced_blob = None;
        if edited {
            return self.move_to_conflict_copy(old_record, "file type changed", None).await;
        }
        let Ok(file_bytes) = self.root.read(&old_record.path) else {
            return Ok(());
        };
        file_record.last_hash = Some(sha256_hex(&file_bytes));
        if !file_record.ftype.is_doc() {
            // An empty synced blob differs from the new one, so the download replaces the unchanged file.
            file_record.synced_blob = Some(String::new());
        }
        Ok(())
    }

    // ---------- blobs ----------

    // ---------- tick ----------

    async fn reconcile_due(&mut self, now: Instant) -> Result<()> {
        for id in self.files.due(now) {
            self.files.unsched(&id);
            if let Err(error) = self.reconcile(&id).await {
                if is_fatal(&error) {
                    return Err(error);
                }
                warn_err(&error);
            }
        }
        Ok(())
    }

    /// Treats parked files whose rename window ended as deleted.
    async fn expire_parked(&mut self, now: Instant) -> Result<()> {
        let mut expired: Vec<(Instant, String)> = self
            .files
            .parked()
            .filter(|(_, parked)| now.duration_since(parked.at) >= RENAME_WINDOW)
            .map(|(id, parked)| (parked.at, id.clone()))
            .collect();
        if expired.is_empty() {
            return Ok(());
        }
        expired.sort();
        let ids: Vec<String> = expired.into_iter().rev().map(|(_, id)| id).collect();
        for id in &ids {
            self.files.unpark(id);
        }
        let real: Vec<String> = ids
            .into_iter()
            .filter(|id| {
                self.files.get(id).is_some_and(|file_record| {
                    !file_record.deleted && self.root.is_gone(&file_record.path) && self.synced(&file_record.path)
                })
            })
            .collect();
        if real.is_empty() {
            return Ok(());
        }
        self.mass_guard(real.len(), "local deletes")?;
        for id in real {
            self.local_deleted(&id).await?;
        }
        Ok(())
    }

    fn drop_idle_docs(&mut self) {
        let idle: Vec<String> = self
            .docs
            .iter()
            .filter(|(id, doc_state)| {
                !doc_state.dirty && doc_state.last_used.elapsed() > DOC_IDLE && !self.files.is_sched(id)
            })
            .map(|(file_id, _)| file_id.clone())
            .collect();
        for id in idle {
            self.docs.remove(&id);
        }
    }

    /// Decides each collision that waits for the content of the other file.
    async fn retry_collisions(&mut self) -> Result<()> {
        for (id, other) in self.files.waiting_collisions() {
            if let Err(error) = self.lose_collision(&id, &other).await {
                debug_err(&error);
            }
        }
        Ok(())
    }

    async fn on_tick(&mut self) -> Result<()> {
        let now = Instant::now();
        self.reconcile_due(now).await?;
        self.expire_parked(now).await?;
        if !self.live_batch.is_empty() && now >= self.live_due {
            self.apply_live_batch().await?;
        }
        self.tags.retain(|_, time| time.until > now);
        if !self.cfg.once && self.ready && now >= self.next_scan {
            self.next_scan = now + SAFETY_SCAN;
            self.scan().await?;
        }
        self.drop_idle_docs();
        self.retry_failed_downloads(now).await;
        if self.conn.is_some() && now >= self.retry_at && self.synced_once {
            self.retry_at = now + PENDING_RETRY;
            self.retry_collisions().await?;
        }
        Ok(())
    }

    async fn flush_everything(&mut self) {
        let _ = self.scan().await;
        for id in self.files.scheduled() {
            self.files.unsched(&id);
            let _ = self.reconcile(&id).await;
        }
        let _ = self.send_pending_index().await;
        for id in self.store.dirty_docs().unwrap_or_default() {
            let _ = self.push_diff(&id).await;
        }
    }

    async fn shutdown_flush(&mut self) {
        info_msg(format_args!("shutting down"));
        let flushed = tokio::time::timeout(FLUSH_TIMEOUT, self.flush_everything()).await;
        if flushed.is_err() {
            warn_msg(format_args!("flush did not finish in 5 seconds"));
        }
        self.set_state("stopped");
    }

    // ---------- history and restore ----------

    fn doc_for_path(&self, path: &str) -> Result<(String, Format)> {
        let n = normalize_path(path).map_err(|_| anyhow!(INVALID_PATH))?;
        let file_record = self
            .rec_by_path(&n)
            .filter(|candidate| !candidate.deleted && candidate.ftype.is_doc())
            .ok_or_else(|| anyhow!("file is not synced"))?;
        Ok((file_record.file.clone(), file_record.format.unwrap_or(Format::Text)))
    }

    async fn run_action(&mut self, action: Action) -> Result<()> {
        match action {
            Action::RestoreDeleted { path } => self.restore_deleted(&path).await?,
            Action::Restore { path, upto } => {
                let n = normalize_path(&path).map_err(|_| anyhow!(INVALID_PATH))?;
                if let Some(version) = upto
                    && self.restore_converted(&n, version).await?
                {
                    return Ok(());
                }
                if self
                    .rec_by_path(&n)
                    .is_some_and(|file_record| !file_record.deleted && !file_record.ftype.is_doc())
                {
                    return self.restore_blob_version(&n, upto).await;
                }
                let (id, format) = self.doc_for_path(&path)?;
                let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
                let upto = match upto {
                    Some(version) => version,
                    None => {
                        let list = list_versions(&connection, &id).await?;
                        list.iter()
                            .map(|version| version.upto)
                            .max()
                            .ok_or_else(|| anyhow!("no versions"))?
                    }
                };
                let version_text = self.version_text(&connection, &id, format, upto).await?;
                self.load_doc(&id)?;
                {
                    let doc_state = self.docs.get_mut(&id).unwrap();
                    apply_file(&doc_state.doc, format, &version_text, crate::codec::RESTORE);
                }
                self.mark_dirty(&id);
                self.persist_doc(&id)?;
                self.reconcile(&id).await?;
                self.audit(
                    AuditKind::Restore,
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

    /// The content of a version from before a type conversion: a blob of a doc, or a snapshot of a blob.
    async fn converted_version(&self, file_record: &Rec, version: i64) -> Result<Option<Vec<u8>>> {
        let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let file = &file_record.file;
        let snapshot = list_versions(&connection, file)
            .await?
            .iter()
            .any(|entry| entry.upto == version);
        let blob = blob_versions(&connection, &self.cfg.codec, file)
            .await?
            .into_iter()
            .find(|entry| entry.rev == version);
        if file_record.ftype.is_doc() {
            return match blob {
                Some(found) if !snapshot => Ok(Some(self.download_attachment(file, &found.blob).await?.1)),
                _ => Ok(None),
            };
        }
        let format = classify(&file_record.path, &self.rules).and_then(|classified| classified.format);
        match format {
            Some(format) if snapshot && blob.is_none() => {
                let text = self.version_text(&connection, file, format, version).await?;
                Ok(Some(text.into_bytes()))
            }
            _ => Ok(None),
        }
    }

    /// Restores such a version as a local edit. Returns false when the version is of the current type.
    async fn restore_converted(&mut self, path: &str, version: i64) -> Result<bool> {
        let Some(file_record) = self.rec_by_path(path).filter(|candidate| !candidate.deleted).cloned() else {
            return Ok(false);
        };
        let Some(content) = self.converted_version(&file_record, version).await? else {
            return Ok(false);
        };
        for dir in self.root.write_atomic(&file_record.path, &content)? {
            self.store.add_dir(&dir)?;
        }
        self.reconcile(&file_record.file).await?;
        self.audit(
            AuditKind::Restore,
            Fields {
                path: Some(file_record.path.clone()),
                doc: Some(file_record.file.clone()),
                message: Some(format!("restored version {version}")),
                ..Fields::default()
            },
        );
        self.flush_audit().await;
        eprintln!("restored version {version}");
        Ok(true)
    }

    fn find_deleted_id(&self, path: &str) -> Result<String> {
        let normal = normalize_path(path).map_err(|_| anyhow!(INVALID_PATH))?;
        let path_key = fold_path(&normal);
        let mut found: Vec<&Rec> = self
            .files
            .values()
            .filter(|file_record| file_record.deleted && fold_path(&file_record.path) == path_key)
            .collect();
        found.sort_by(|left_record, right_record| left_record.file.cmp(&right_record.file));
        match found.as_slice() {
            [] => bail!("no deleted file with this path"),
            [one] => Ok(one.file.clone()),
            many => {
                for file_record in many {
                    eprintln!(
                        "{}  {}  {}",
                        file_record.file,
                        file_record.ftype.as_str(),
                        file_record.path
                    );
                }
                bail!("several deleted files had this path");
            }
        }
    }

    async fn restore_deleted(&mut self, path: &str) -> Result<()> {
        let id = self.find_deleted_id(path)?;
        let file_record = self.files[&id].clone();
        let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let mut blob: Option<(String, Vec<u8>)> = None;
        if file_record.ftype.is_doc() {
            self.load_doc(&id)?;
            self.docs.get_mut(&id).unwrap().seq = 0;
            self.pull_doc(&id).await?;
        } else {
            let newest = blob_versions(&connection, &self.cfg.codec, &id)
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| anyhow!("the server has no copy of this file any more"))?;
            let (_, plain) = self.download_attachment(&id, &newest.blob).await?;
            blob = Some((newest.blob, plain));
        }
        let mut new_path = file_record.path.clone();
        if self.by_key.contains_key(&self.path_key(&new_path)) {
            new_path = self.unique_path(&new_path);
        }
        {
            let stored = self.files.get_mut(&id).unwrap();
            stored.deleted = false;
            stored.last_hash = None;
            stored.synced_blob = None;
            stored.mtime_ms = 0;
            stored.size = 0;
        }
        self.set_path(&id, &new_path);
        if let Some((content_hash, plain)) = blob {
            self.write_blob_local(&id, &content_hash, &plain)?;
        }
        self.put_index(&id).await?;
        if file_record.ftype.is_doc() {
            self.reconcile(&id).await?;
        }
        self.audit(
            AuditKind::Restore,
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

    async fn version_text(&self, conn: &Conn, id: &str, format: Format, upto: i64) -> Result<String> {
        match conn
            .request(|rid| ClientMsg::GetSnapshot {
                id: rid,
                doc: id.to_string(),
                upto,
            })
            .await?
        {
            ServerMsg::SnapshotData { data, .. } => {
                let plain_bytes = self
                    .cfg
                    .codec
                    .open(Kind::Snapshot, id, &b64d(&data)?)
                    .map_err(|error| anyhow!("{error}"))?;
                let tmp = crate::codec::new_doc();
                apply_update(&tmp, &plain_bytes, REMOTE).map_err(|error| anyhow!("{error}"))?;
                Ok(render_file(&tmp, format, None))
            }
            ServerMsg::Error { message, .. } => bail!("{message}"),
            other => Err(unexpected_reply(&other)),
        }
    }
}

pub async fn list_versions(connection: &Conn, doc: &str) -> Result<Vec<VersionInfo>> {
    match connection
        .request(|rid| ClientMsg::Versions {
            id: rid,
            doc: doc.to_string(),
        })
        .await?
    {
        ServerMsg::Versions { list, .. } => Ok(list),
        ServerMsg::Error { message, .. } => bail!("{message}"),
        other => Err(unexpected_reply(&other)),
    }
}

#[cfg(test)]
mod tests;
