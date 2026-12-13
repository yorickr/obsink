use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::frames::{
    AuditDevice, AuditKind, AuditRow, Entry, EntryType, RowKind, VersionInfo,
};
use obsink_protocol::ids::FileType;
use diesel::connection::SimpleConnection;
use diesel::dsl::{count_star, max};
use diesel::prelude::*;
use diesel::sql_types::{Binary, Text};
use diesel::sqlite::SqliteConnection;
use diesel::upsert::excluded;
use diesel_migrations::{EmbeddedMigrations, MigrationHarness, embed_migrations};
use std::collections::HashSet;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

mod schema;
use schema::{audit, blob_history, blobs, devices, docseq, files, pairing, snapshots, updates, vault};

const MIGRATIONS: EmbeddedMigrations = embed_migrations!("migrations");

pub type Error = Box<dyn std::error::Error + Send + Sync>;

#[diesel::declare_sql_function]
extern "SQL" {
    fn length(data: Binary) -> diesel::sql_types::BigInt;
}

#[allow(clippy::min_ident_chars)]
pub struct Db(Mutex<SqliteConnection>);

/// Diesel's `transaction` leaves the transaction open on a panic. This one rolls it back.
fn transaction<T, E: From<diesel::result::Error>>(
    connection: &mut SqliteConnection,
    work: impl FnOnce(&mut SqliteConnection) -> Result<T, E>,
) -> Result<T, E> {
    let mut panic = None;
    let outcome = connection.transaction(|transaction| {
        catch_unwind(AssertUnwindSafe(|| work(transaction))).unwrap_or_else(|payload| {
            panic = Some(payload);
            Err(diesel::result::Error::RollbackTransaction.into())
        })
    });
    if let Some(payload) = panic {
        resume_unwind(payload);
    }
    outcome
}

fn doc_seq(connection: &mut SqliteConnection, doc: &str) -> QueryResult<i64> {
    Ok(docseq::table
        .filter(docseq::doc_id.eq(doc))
        .select(docseq::seq)
        .first(connection)
        .optional()?
        .unwrap_or(0))
}

fn max_rev(connection: &mut SqliteConnection) -> QueryResult<i64> {
    Ok(files::table
        .select(max(files::rev))
        .first::<Option<i64>>(connection)?
        .unwrap_or(0))
}

fn blob_known(connection: &mut SqliteConnection, content_hash: &str) -> QueryResult<Option<i64>> {
    blobs::table
        .filter(blobs::hash.eq(content_hash))
        .select(blobs::size)
        .first(connection)
        .optional()
}

#[derive(Queryable)]
pub struct BlobVersion {
    pub rev: i64,
    pub blob: String,
    pub meta: String,
    pub created: i64,
    pub size: i64,
}

pub struct Vault {
    pub salt: String,
    pub kdf: String,
    pub key_check: String,
}

pub const BLOB_GRACE_SECS: i64 = 3600;

pub enum PutError {
    Conflict(String),
    Invalid(&'static str),
}

#[derive(Queryable)]
pub struct DeviceRow {
    pub id: String,
    pub name: String,
    pub created: i64,
    pub method: String,
}

#[derive(Debug, PartialEq, Queryable)]
pub struct Snapshot {
    pub upto: i64,
    pub data: Vec<u8>,
}

#[derive(Debug, PartialEq, Queryable)]
pub struct Update {
    pub seq: i64,
    pub data: Vec<u8>,
}

pub struct PullResult {
    pub snapshot: Option<Snapshot>,
    pub updates: Vec<Update>,
    pub seq: i64,
}

/// Why `index_put` rolls its transaction back.
enum TxError {
    Put(PutError),
    Sql(diesel::result::Error),
}

impl From<diesel::result::Error> for TxError {
    fn from(error: diesel::result::Error) -> Self {
        TxError::Sql(error)
    }
}

impl From<PutError> for TxError {
    fn from(error: PutError) -> Self {
        TxError::Put(error)
    }
}

#[derive(Queryable)]
struct AuditRecord {
    id: i64,
    time: i64,
    device: String,
    kind: String,
    doc: Option<String>,
    seq: Option<i64>,
    size: Option<i64>,
    payload: Option<Vec<u8>>,
}

#[derive(Queryable)]
struct FileRecord {
    file: String,
    kind: String,
    path_key: String,
    meta: String,
    blob: Option<String>,
    deleted: bool,
    rev: i64,
}

/// The stored entry that `index_put` replaces.
#[derive(Queryable)]
struct Existing {
    kind: String,
    blob: Option<String>,
}

#[derive(Queryable)]
struct BlobRow {
    hash: String,
    unref_since: Option<i64>,
    created: i64,
}

#[derive(Queryable)]
struct SnapshotSize {
    upto: i64,
    created: i64,
    size: i64,
}

fn random_epoch() -> String {
    hex::encode(rand::random::<[u8; 8]>())
}

impl Db {
    pub fn epoch(&self) -> String {
        vault::table
            .filter(vault::key.eq("epoch"))
            .select(vault::value)
            .first(&mut *self.c())
            .unwrap()
    }

    pub fn new_epoch(&self) -> String {
        let epoch = random_epoch();
        diesel::insert_into(vault::table)
            .values((vault::key.eq("epoch"), vault::value.eq(&epoch)))
            .on_conflict(vault::key)
            .do_update()
            .set(vault::value.eq(&epoch))
            .execute(&mut *self.c())
            .unwrap();
        epoch
    }

    pub fn open(path: &Path) -> Result<Db, Error> {
        let url = path.to_str().ok_or("database path is not UTF-8")?;
        let mut connection = SqliteConnection::establish(url)?;
        connection.batch_execute(
            "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
        )?;
        // The write lock stops a second process from running the same migration.
        connection.immediate_transaction::<_, Error, _>(|transaction| {
            transaction.run_pending_migrations(MIGRATIONS)?;
            Ok(())
        })?;
        diesel::insert_or_ignore_into(vault::table)
            .values((vault::key.eq("epoch"), vault::value.eq(random_epoch())))
            .execute(&mut connection)?;
        Ok(Db(Mutex::new(connection)))
    }

    pub fn backup_to(&self, dest: &Path) -> Result<(), Error> {
        let tmp = dest.join("sync.db.tmp");
        let _ = std::fs::remove_file(&tmp);
        diesel::sql_query("VACUUM INTO ?")
            .bind::<Text, _>(tmp.to_string_lossy())
            .execute(&mut *self.c())?;
        std::fs::File::open(&tmp)?.sync_all()?;
        let _ = std::fs::remove_file(dest.join("sync.db-wal"));
        let _ = std::fs::remove_file(dest.join("sync.db-shm"));
        std::fs::rename(&tmp, dest.join("sync.db"))?;
        Ok(())
    }

    #[allow(clippy::min_ident_chars)]
    fn c(&self) -> std::sync::MutexGuard<'_, SqliteConnection> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn create_pairing(&self, code_hash: &str, expires: i64) {
        diesel::replace_into(pairing::table)
            .values((pairing::code_hash.eq(code_hash), pairing::expires.eq(expires)))
            .execute(&mut *self.c())
            .unwrap();
    }

    pub fn consume_pairing(&self, code_hash: &str, now: i64) -> bool {
        let connection = &mut *self.c();
        diesel::delete(pairing::table.filter(pairing::expires.lt(now)))
            .execute(connection)
            .unwrap();
        diesel::delete(pairing::table.filter(pairing::code_hash.eq(code_hash)))
            .execute(connection)
            .unwrap()
            == 1
    }

    pub fn add_device(&self, id: &str, name: &str, pubkey: &str, now: i64) {
        diesel::insert_into(devices::table)
            .values((
                devices::id.eq(id),
                devices::name.eq(name),
                devices::method.eq("device_key"),
                devices::pubkey.eq(pubkey),
                devices::created.eq(now),
            ))
            .execute(&mut *self.c())
            .unwrap();
    }

    /// Returns false for a revoked device.
    pub fn upsert_oidc_device(&self, id: &str, name: &str, now: i64) -> bool {
        let upsert = diesel::insert_into(devices::table)
            .values((
                devices::id.eq(id),
                devices::name.eq(name),
                devices::method.eq("oidc"),
                devices::created.eq(now),
            ))
            .on_conflict(devices::id)
            .do_update()
            .set(devices::name.eq(excluded(devices::name)));
        diesel::query_dsl::methods::FilterDsl::filter(upsert, devices::revoked.eq(false))
            .execute(&mut *self.c())
            .unwrap()
            == 1
    }

    pub fn device_pubkey(&self, id: &str) -> Option<String> {
        devices::table
            .filter(devices::id.eq(id).and(devices::revoked.eq(false)))
            .select(devices::pubkey)
            .first::<Option<String>>(&mut *self.c())
            .optional()
            .unwrap()
            .flatten()
    }

    pub fn device_exists(&self, id: &str) -> bool {
        devices::table
            .filter(devices::id.eq(id).and(devices::revoked.eq(false)))
            .select(devices::id)
            .first::<String>(&mut *self.c())
            .optional()
            .unwrap()
            .is_some()
    }

    pub fn list_devices(&self) -> Vec<DeviceRow> {
        devices::table
            .filter(devices::revoked.eq(false))
            .order((devices::created, devices::id))
            .select((devices::id, devices::name, devices::created, devices::method))
            .load(&mut *self.c())
            .unwrap()
    }

    pub fn revoke_device(&self, id: &str) -> bool {
        diesel::update(devices::table.filter(devices::id.eq(id).and(devices::revoked.eq(false))))
            .set(devices::revoked.eq(true))
            .execute(&mut *self.c())
            .unwrap()
            == 1
    }

    pub fn device_name(&self, id: &str) -> Option<String> {
        devices::table
            .filter(devices::id.eq(id))
            .select(devices::name)
            .first(&mut *self.c())
            .optional()
            .unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn audit_add(
        &self,
        now: i64,
        device: &str,
        kind: AuditKind,
        doc: Option<&str>,
        seq: Option<i64>,
        size: Option<i64>,
        payload: Option<&[u8]>,
    ) {
        diesel::insert_into(audit::table)
            .values((
                audit::time.eq(now),
                audit::device.eq(device),
                audit::kind.eq(kind.as_str()),
                audit::doc.eq(doc),
                audit::seq.eq(seq),
                audit::size.eq(size),
                audit::payload.eq(payload),
            ))
            .execute(&mut *self.c())
            .unwrap();
    }

    /// Deletes rows older than `retention_secs` and all but the newest `max_rows`.
    pub fn audit_prune(&self, now: i64, retention_secs: i64, max_rows: i64) -> usize {
        let connection = &mut *self.c();
        let old = diesel::delete(audit::table.filter(audit::time.lt(now - retention_secs)))
            .execute(connection)
            .unwrap();
        let newest: Option<i64> = audit::table
            .select(max(audit::id))
            .first(connection)
            .unwrap();
        let over = newest.map_or(0, |newest| {
            diesel::delete(audit::table.filter(audit::id.le(newest - max_rows.max(1))))
                .execute(connection)
                .unwrap()
        });
        old + over
    }

    /// Returns the newest `limit` rows with `id > after`, oldest first.
    pub fn audit_since(&self, after: i64, since_time: i64, limit: i64) -> Vec<AuditRow> {
        let rows: Vec<AuditRecord> = audit::table
            .filter(audit::id.gt(after).and(audit::time.ge(since_time)))
            .order(audit::id.desc())
            .limit(limit)
            .load(&mut *self.c())
            .unwrap();
        rows.into_iter()
            .rev()
            .map(|record| AuditRow {
                id: record.id,
                time: record.time,
                device: record.device,
                kind: row_kind(record.kind),
                doc: record.doc,
                seq: record.seq,
                size: record.size,
                payload: record.payload.map(|path| B64.encode(path)),
            })
            .collect()
    }

    pub fn audit_devices(&self) -> Vec<AuditDevice> {
        self.list_devices()
            .into_iter()
            .map(|device| AuditDevice { id: device.id, name: device.name })
            .collect()
    }

    pub fn vault_get(&self) -> Option<Vault> {
        let connection = &mut *self.c();
        let mut get = |key: &str| -> Option<String> {
            vault::table
                .filter(vault::key.eq(key))
                .select(vault::value)
                .first(connection)
                .optional()
                .unwrap()
        };
        Some(Vault {
            salt: get("salt")?,
            kdf: get("kdf")?,
            key_check: get("key_check")?,
        })
    }

    pub fn vault_init(&self, value: &Vault) -> bool {
        transaction(&mut self.c(), |transaction| {
                let exists: i64 = vault::table
                    .filter(vault::key.eq("salt"))
                    .select(count_star())
                    .first(transaction)?;
                if exists > 0 {
                    return Ok(false);
                }
                for (setting_name, setting_value) in [
                    ("salt", &value.salt),
                    ("kdf", &value.kdf),
                    ("key_check", &value.key_check),
                ] {
                    diesel::insert_into(vault::table)
                        .values((vault::key.eq(setting_name), vault::value.eq(setting_value)))
                        .execute(transaction)?;
                }
                QueryResult::Ok(true)
            })
            .unwrap()
    }

    pub fn push_update(&self, doc: &str, data: &[u8], now: i64) -> i64 {
        transaction(&mut self.c(), |transaction| {
                let seq = doc_seq(transaction, doc)? + 1;
                diesel::replace_into(docseq::table)
                    .values((docseq::doc_id.eq(doc), docseq::seq.eq(seq)))
                    .execute(transaction)?;
                diesel::insert_into(updates::table)
                    .values((
                        updates::doc_id.eq(doc),
                        updates::seq.eq(seq),
                        updates::data.eq(data),
                        updates::created.eq(now),
                    ))
                    .execute(transaction)?;
                QueryResult::Ok(seq)
            })
            .unwrap()
    }

    pub fn pull(&self, doc: &str, after: i64) -> PullResult {
        transaction(&mut self.c(), |transaction| {
                let seq = doc_seq(transaction, doc)?;
                let snap: Option<Snapshot> = snapshots::table
                    .filter(snapshots::doc_id.eq(doc))
                    .order(snapshots::upto.desc())
                    .select((snapshots::upto, snapshots::data))
                    .first(transaction)
                    .optional()?;
                let snapshot = snap.filter(|snap| after < snap.upto);
                let from = snapshot.as_ref().map(|chosen| chosen.upto).unwrap_or(after).max(after);
                let updates = updates::table
                    .filter(updates::doc_id.eq(doc).and(updates::seq.gt(from)))
                    .order(updates::seq)
                    .select((updates::seq, updates::data))
                    .load(transaction)?;
                QueryResult::Ok(PullResult {
                    snapshot,
                    updates,
                    seq,
                })
            })
            .unwrap()
    }

    pub fn put_snapshot(
        &self,
        doc: &str,
        upto: i64,
        data: &[u8],
        now: i64,
        retention: i64,
    ) -> Result<(), &'static str> {
        transaction(&mut self.c(), |transaction| {
                if upto < 1 || upto > doc_seq(transaction, doc)? {
                    return Ok(Err("snapshot beyond log"));
                }
                let latest: Option<i64> = snapshots::table
                    .filter(snapshots::doc_id.eq(doc))
                    .select(max(snapshots::upto))
                    .first(transaction)?;
                if upto <= latest.unwrap_or(0) {
                    return Ok(Ok(()));
                }
                diesel::insert_into(snapshots::table)
                    .values((
                        snapshots::doc_id.eq(doc),
                        snapshots::upto.eq(upto),
                        snapshots::data.eq(data),
                        snapshots::created.eq(now),
                    ))
                    .execute(transaction)?;
                diesel::delete(updates::table.filter(updates::doc_id.eq(doc).and(updates::seq.le(upto))))
                    .execute(transaction)?;
                let kept: Vec<i64> = snapshots::table
                    .filter(snapshots::doc_id.eq(doc))
                    .order(snapshots::upto.desc())
                    .limit(retention.max(1))
                    .select(snapshots::upto)
                    .load(transaction)?;
                diesel::delete(
                    snapshots::table
                        .filter(snapshots::doc_id.eq(doc).and(snapshots::upto.ne_all(kept))),
                )
                .execute(transaction)?;
                QueryResult::Ok(Ok(()))
            })
            .unwrap()
    }

    pub fn list_versions(&self, doc: &str) -> Vec<VersionInfo> {
        let rows: Vec<SnapshotSize> = snapshots::table
            .filter(snapshots::doc_id.eq(doc))
            .order(snapshots::upto)
            .select((snapshots::upto, snapshots::created, length(snapshots::data)))
            .load(&mut *self.c())
            .unwrap();
        rows.into_iter()
            .map(|SnapshotSize { upto, created, size }| VersionInfo { upto, created, size })
            .collect()
    }

    pub fn get_snapshot(&self, doc: &str, upto: i64) -> Option<Vec<u8>> {
        snapshots::table
            .filter(snapshots::doc_id.eq(doc).and(snapshots::upto.eq(upto)))
            .select(snapshots::data)
            .first(&mut *self.c())
            .optional()
            .unwrap()
    }

    pub fn index_rev(&self) -> i64 {
        max_rev(&mut self.c()).unwrap()
    }

    pub fn index_put(&self, entry: &Entry, now: i64) -> Result<Entry, PutError> {
        let stored = transaction::<_, TxError>(&mut self.c(), |transaction| {
            let existing: Option<Existing> = files::table
                .filter(files::file.eq(&entry.file))
                .select((files::kind, files::blob))
                .first(transaction)
                .optional()?;
            let existing_kind = existing.as_ref().and_then(|stored| FileType::parse(&stored.kind));
            check_index_entry(transaction, entry, existing_kind)?;
            let rev = max_rev(transaction)? + 1;
            let values = (
                files::kind.eq(entry.kind.as_str()),
                files::path_key.eq(&entry.path_key),
                files::meta.eq(&entry.meta),
                files::blob.eq(&entry.blob),
                files::deleted.eq(entry.deleted),
                files::rev.eq(rev),
            );
            diesel::insert_into(files::table)
                .values((files::file.eq(&entry.file), values))
                .on_conflict(files::file)
                .do_update()
                .set(values)
                .execute(transaction)?;
            if let Some(content_hash) = &entry.blob {
                let old = existing.and_then(|stored| stored.blob);
                if old.as_ref() != Some(content_hash) {
                    diesel::insert_into(blob_history::table)
                        .values((
                            blob_history::file.eq(&entry.file),
                            blob_history::rev.eq(rev),
                            blob_history::blob.eq(content_hash),
                            blob_history::meta.eq(&entry.meta),
                            blob_history::created.eq(now),
                        ))
                        .execute(transaction)?;
                }
            }
            Ok(rev)
        });
        match stored {
            Ok(rev) => {
                let mut out = entry.clone();
                out.rev = Some(rev);
                Ok(out)
            }
            Err(TxError::Put(error)) => Err(error),
            Err(TxError::Sql(error)) => panic!("index_put: {error}"),
        }
    }

    pub fn index_since(&self, after: i64) -> (i64, Vec<Entry>) {
        let connection = &mut *self.c();
        let rows: Vec<FileRecord> = files::table
            .filter(files::rev.gt(after))
            .order(files::rev)
            .load(connection)
            .unwrap();
        let entries: Vec<Entry> = rows
            .into_iter()
            .map(|record| Entry {
                file: record.file,
                kind: entry_type(record.kind),
                path_key: record.path_key,
                meta: record.meta,
                blob: record.blob,
                deleted: record.deleted,
                rev: Some(record.rev),
            })
            .collect();
        let rev = entries
            .last()
            .and_then(|entry| entry.rev)
            .unwrap_or_else(|| max_rev(connection).unwrap());
        (rev, entries)
    }

    pub fn record_blob(&self, content_hash: &str, size: i64, now: i64) {
        diesel::insert_into(blobs::table)
            .values((
                blobs::hash.eq(content_hash),
                blobs::size.eq(size),
                blobs::created.eq(now),
            ))
            .on_conflict(blobs::hash)
            .do_update()
            .set(blobs::unref_since.eq(None::<i64>))
            .execute(&mut *self.c())
            .unwrap();
    }

    pub fn blob_size(&self, content_hash: &str) -> Option<i64> {
        blob_known(&mut self.c(), content_hash).ok().flatten()
    }

    pub fn blob_versions(&self, file: &str) -> Vec<BlobVersion> {
        blob_history::table
            .inner_join(blobs::table.on(blobs::hash.eq(blob_history::blob)))
            .filter(blob_history::file.eq(file))
            .order(blob_history::rev.desc())
            .select((
                blob_history::rev,
                blob_history::blob,
                blob_history::meta,
                blob_history::created,
                blobs::size,
            ))
            .load(&mut *self.c())
            .unwrap()
    }

    pub fn forget_blobs(&self, hashes: &[String]) {
        let connection = &mut *self.c();
        for content_hash in hashes {
            diesel::delete(blobs::table.filter(blobs::hash.eq(content_hash)))
                .execute(connection)
                .unwrap();
            diesel::delete(blob_history::table.filter(blob_history::blob.eq(content_hash)))
                .execute(connection)
                .unwrap();
        }
    }

    pub fn gc_blobs(&self, now: i64, retention_secs: i64) -> Vec<String> {
        let connection = &mut *self.c();
        let referenced: HashSet<String> = files::table
            .filter(files::deleted.eq(false).and(files::blob.is_not_null()))
            .select(files::blob)
            .load::<Option<String>>(connection)
            .unwrap()
            .into_iter()
            .flatten()
            .collect();
        let all: Vec<BlobRow> = blobs::table
            .select((blobs::hash, blobs::unref_since, blobs::created))
            .load(connection)
            .unwrap();
        let mut set_unref = |content_hash: &str, since: Option<i64>| {
            diesel::update(blobs::table.filter(blobs::hash.eq(content_hash)))
                .set(blobs::unref_since.eq(since))
                .execute(connection)
                .unwrap();
        };
        let mut dead = Vec::new();
        for BlobRow { hash: content_hash, unref_since: since, created } in all {
            let young = now - created < BLOB_GRACE_SECS;
            if referenced.contains(&content_hash) {
                if since.is_some() {
                    set_unref(&content_hash, None);
                }
                continue;
            }
            match since {
                None => {
                    set_unref(&content_hash, Some(now));
                    if retention_secs <= 0 && !young {
                        dead.push(content_hash);
                    }
                }
                Some(unref_since) if now - unref_since >= retention_secs && !young => dead.push(content_hash),
                _ => {}
            }
        }
        dead
    }
}

fn row_kind(name: String) -> RowKind {
    name.parse()
        .map_or_else(|_| RowKind::Unknown(name), RowKind::Known)
}

fn entry_type(name: String) -> EntryType {
    match FileType::parse(&name) {
        Some(file_type) => file_type.into(),
        None => EntryType::Unknown(name),
    }
}

/// The type changes that a client may make to an existing file.
fn type_change_allowed(from: FileType, to: FileType) -> bool {
    from == to
        || from == FileType::Blob
        || to == FileType::Blob
        || (from == FileType::Data && to == FileType::Config)
}

/// Rejects an index entry whose type change is not allowed, whose blob is missing or whose path is taken.
fn check_index_entry(
    txn: &mut SqliteConnection,
    entry: &Entry,
    existing_kind: Option<FileType>,
) -> Result<(), TxError> {
    let allowed = |from| matches!(entry.kind, EntryType::Known(to) if type_change_allowed(from, to));
    if existing_kind.is_some_and(|from| !allowed(from)) {
        return Err(PutError::Invalid("type is immutable").into());
    }
    if let Some(content_hash) = &entry.blob {
        if blob_known(txn, content_hash)?.is_none() {
            return Err(PutError::Invalid("blob not uploaded").into());
        }
        diesel::update(blobs::table.filter(blobs::hash.eq(content_hash)))
            .set(blobs::unref_since.eq(None::<i64>))
            .execute(txn)?;
    }
    if !entry.deleted {
        let other: Option<String> = files::table
            .filter(files::path_key.eq(&entry.path_key))
            .filter(files::deleted.eq(false))
            .filter(files::file.ne(&entry.file))
            .select(files::file)
            .first(txn)
            .optional()?;
        if let Some(file) = other {
            return Err(PutError::Conflict(file).into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Db {
        let f = tempfile::NamedTempFile::new().unwrap();
        let d = Db::open(f.path()).unwrap();
        std::mem::forget(f);
        d
    }

    fn entry(file: &str, key_digit: &str, deleted: bool) -> Entry {
        Entry {
            file: file.repeat(32),
            kind: FileType::Note.into(),
            path_key: key_digit.repeat(64),
            meta: "AA==".into(),
            blob: None,
            deleted,
            rev: None,
        }
    }

    fn put_as(d: &Db, file: &str, kind: FileType) -> bool {
        let mut changed = entry(file, file, false);
        changed.kind = kind.into();
        d.index_put(&changed, 0).is_ok()
    }

    #[test]
    fn index_put_allows_conversions() {
        use FileType::{Blob, Canvas, Config, Data, Note};
        let d = db();
        let allowed = [
            (Note, Blob),
            (Canvas, Blob),
            (Data, Blob),
            (Config, Blob),
            (Blob, Note),
            (Blob, Canvas),
            (Blob, Data),
            (Blob, Config),
            (Data, Config),
        ];
        for (i, (from, to)) in allowed.into_iter().enumerate() {
            let file = format!("{i:x}");
            assert!(put_as(&d, &file, from));
            assert!(put_as(&d, &file, to), "{from:?} to {to:?}");
            let (_, entries) = d.index_since(0);
            let stored = entries.iter().find(|e| e.file == file.repeat(32)).unwrap();
            assert_eq!(stored.kind, to.into());
        }
    }

    #[test]
    fn index_put_rejects_other_type_changes() {
        use FileType::{Canvas, Config, Data, Note};
        let d = db();
        let rejected = [
            (Note, Canvas),
            (Note, Data),
            (Note, Config),
            (Canvas, Note),
            (Data, Note),
            (Config, Data),
        ];
        for (i, (from, to)) in rejected.into_iter().enumerate() {
            let file = format!("{i:x}");
            assert!(put_as(&d, &file, from));
            assert!(!put_as(&d, &file, to), "{from:?} to {to:?}");
        }
    }

    /// Opens a database that has this `devices` table.
    fn open_with(sql: &str) -> Db {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut connection = SqliteConnection::establish(file.path().to_str().unwrap()).unwrap();
        connection.batch_execute(sql).unwrap();
        drop(connection);
        let d = Db::open(file.path()).unwrap();
        std::mem::forget(file);
        d
    }

    #[test]
    fn an_old_database_gets_the_revoked_column() {
        let d = open_with(
            "CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL, pubkey TEXT, created INTEGER NOT NULL);
            INSERT INTO devices VALUES ('a', 'a', 'oidc', NULL, 1);",
        );
        assert!(d.revoke_device("a"));
    }

    #[test]
    fn a_revoked_device_stays_revoked() {
        let d = open_with(
            "CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL, pubkey TEXT, created INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
            INSERT INTO devices VALUES ('a', 'a', 'oidc', NULL, 1, 1);",
        );
        assert!(!d.device_exists("a"));
    }

    #[derive(QueryableByName)]
    struct Pragma {
        #[diesel(sql_type = diesel::sql_types::BigInt)]
        value: i64,
    }

    fn pragma(d: &Db, name: &str) -> i64 {
        let column = if name == "busy_timeout" { "timeout" } else { name };
        diesel::sql_query(format!("SELECT {column} AS value FROM pragma_{name}"))
            .get_result::<Pragma>(&mut *d.c())
            .unwrap()
            .value
    }

    #[test]
    fn open_uses_full_synchronous() {
        let d = db();
        assert_eq!(pragma(&d, "synchronous"), 2);
        assert_eq!(pragma(&d, "busy_timeout"), 5000);
    }

    #[test]
    fn seq_survives_compaction() {
        let d = db();
        for i in 0..5u8 {
            assert_eq!(d.push_update("doc", &[i], 0), i as i64 + 1);
        }
        d.put_snapshot("doc", 3, b"snap", 0, 20).unwrap();
        let p = d.pull("doc", 0);
        assert_eq!(p.snapshot.unwrap().upto, 3);
        assert_eq!(
            p.updates.iter().map(|u| u.seq).collect::<Vec<_>>(),
            vec![4, 5]
        );
        assert_eq!(d.push_update("doc", &[9], 0), 6);
        let p = d.pull("doc", 4);
        assert!(p.snapshot.is_none());
        assert_eq!(p.updates.len(), 2);
    }

    #[test]
    fn audit_round_trips_kind() {
        let d = db();
        d.audit_add(1, "dev", AuditKind::IndexPut, None, None, None, None);
        assert_eq!(d.audit_since(0, 0, 10)[0].kind, RowKind::Known(AuditKind::IndexPut));
    }

    #[test]
    fn audit_prunes_by_age_and_rows() {
        let d = db();
        for t in [10, 20, 30, 40, 50] {
            d.audit_add(t, "dev", AuditKind::Push, Some("doc"), Some(t), Some(1), None);
        }
        assert_eq!(d.audit_prune(60, 35, 100), 2);
        let ids: Vec<i64> = d.audit_since(0, 0, 100).iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![3, 4, 5]);
        assert_eq!(d.audit_prune(60, 1000, 2), 1);
        let ids: Vec<i64> = d.audit_since(0, 0, 100).iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![4, 5]);
        d.audit_add(70, "dev", AuditKind::Push, None, None, None, None);
        assert_eq!(d.audit_since(0, 0, 100).last().unwrap().id, 6);
    }

    #[test]
    fn audit_since_returns_newest_rows() {
        let d = db();
        for t in 1..=5 {
            d.audit_add(t, "dev", AuditKind::Connect, None, None, None, Some(b"x"));
        }
        let rows = d.audit_since(0, 0, 2);
        assert_eq!(rows.iter().map(|r| r.id).collect::<Vec<_>>(), vec![4, 5]);
        assert_eq!(rows[0].payload.as_deref(), Some("eA=="));
        assert_eq!(d.audit_since(3, 0, 100).len(), 2);
        assert_eq!(d.audit_since(0, 4, 100).len(), 2);
    }

    #[test]
    fn snapshot_must_not_pass_log() {
        let d = db();
        d.push_update("doc", b"x", 0);
        assert!(d.put_snapshot("doc", 2, b"s", 0, 20).is_err());
    }

    #[test]
    fn snapshot_retention() {
        let d = db();
        for i in 0..6u8 {
            d.push_update("doc", &[i], 0);
            d.put_snapshot("doc", i as i64 + 1, &[i], 0, 3).unwrap();
        }
        let v: Vec<i64> = d.list_versions("doc").iter().map(|v| v.upto).collect();
        assert_eq!(v, vec![4, 5, 6]);
    }

    #[test]
    fn path_conflict_and_rename() {
        let d = db();
        d.index_put(&entry("a", "1", false), 0).ok().unwrap();
        match d.index_put(&entry("b", "1", false), 0) {
            Err(PutError::Conflict(f)) => assert_eq!(f, "a".repeat(32)),
            _ => panic!("expected conflict"),
        }
        d.index_put(&entry("a", "2", false), 0).ok().unwrap();
        d.index_put(&entry("b", "1", false), 0).ok().unwrap();
        d.index_put(&entry("b", "1", true), 0).ok().unwrap();
        d.index_put(&entry("c", "1", false), 0).ok().unwrap();
    }

    #[test]
    fn index_revs_increase() {
        let d = db();
        let a = d
            .index_put(&entry("a", "1", false), 0)
            .ok()
            .unwrap()
            .rev
            .unwrap();
        let b = d
            .index_put(&entry("b", "2", false), 0)
            .ok()
            .unwrap()
            .rev
            .unwrap();
        assert!(b > a);
        let (rev, es) = d.index_since(a);
        assert_eq!(rev, b);
        assert_eq!(es.len(), 1);
    }

    #[test]
    fn gc_respects_retention_and_references() {
        let d = db();
        let kept_hash = "1".repeat(64);
        let dropped_hash = "2".repeat(64);
        let g = BLOB_GRACE_SECS;
        d.record_blob(&kept_hash, 1, 0);
        d.record_blob(&dropped_hash, 1, 0);
        let mut e = entry("a", "1", false);
        e.kind = FileType::Blob.into();
        e.blob = Some(kept_hash.clone());
        d.index_put(&e, 0).ok().unwrap();
        assert!(d.gc_blobs(g + 100, 50).is_empty());
        assert!(d.gc_blobs(g + 120, 50).is_empty());
        assert_eq!(d.gc_blobs(g + 200, 50), vec![dropped_hash.clone()]);
        d.forget_blobs(&[dropped_hash]);
        e.deleted = true;
        d.index_put(&e, 0).ok().unwrap();
        assert!(d.gc_blobs(g + 300, 50).is_empty());
        assert_eq!(d.gc_blobs(g + 400, 50), vec![kept_hash]);
    }

    #[test]
    fn index_put_rejects_unknown_blob() {
        let d = db();
        let mut e = entry("a", "1", false);
        e.kind = FileType::Blob.into();
        e.blob = Some("1".repeat(64));
        assert!(matches!(
            d.index_put(&e, 0),
            Err(PutError::Invalid("blob not uploaded"))
        ));
    }

    #[test]
    fn index_put_clears_unref_since() {
        let d = db();
        let h = "1".repeat(64);
        d.record_blob(&h, 1, 0);
        d.gc_blobs(10, 1000);
        let since = |d: &Db| -> Option<i64> {
            blobs::table
                .filter(blobs::hash.eq(&h))
                .select(blobs::unref_since)
                .first(&mut *d.c())
                .unwrap()
        };
        assert!(since(&d).is_some());
        let mut e = entry("a", "1", false);
        e.kind = FileType::Blob.into();
        e.blob = Some(h.clone());
        d.index_put(&e, 0).ok().unwrap();
        assert!(since(&d).is_none());
    }

    #[test]
    fn gc_keeps_young_blob_at_retention_zero() {
        let d = db();
        let h = "1".repeat(64);
        d.record_blob(&h, 1, 1000);
        assert!(d.gc_blobs(1000, 0).is_empty());
        assert_eq!(d.gc_blobs(1000 + BLOB_GRACE_SECS, 0), vec![h]);
    }

    #[test]
    fn history_records_each_blob_change() {
        let d = db();
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        d.record_blob(&a, 1, 0);
        d.record_blob(&b, 2, 0);
        let mut e = entry("a", "1", false);
        e.kind = FileType::Blob.into();
        for (h, now) in [(&a, 10), (&b, 20), (&b, 30)] {
            e.blob = Some(h.clone());
            d.index_put(&e, now).ok().unwrap();
        }
        let v = d.blob_versions(&e.file);
        assert_eq!(v.len(), 2);
        assert_eq!(
            (v[0].blob.as_str(), v[0].created, v[0].size),
            (b.as_str(), 20, 2)
        );
        assert_eq!(v[1].blob, a);
        assert!(v[0].rev > v[1].rev);
    }

    #[test]
    fn history_dies_with_blob() {
        let d = db();
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        d.record_blob(&a, 1, 0);
        d.record_blob(&b, 2, 0);
        let mut e = entry("a", "1", false);
        e.kind = FileType::Blob.into();
        for h in [&a, &b] {
            e.blob = Some(h.clone());
            d.index_put(&e, 0).ok().unwrap();
        }
        d.forget_blobs(&[a]);
        let v = d.blob_versions(&e.file);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].blob, b);
    }

    #[test]
    fn a_failed_write_does_not_break_later_requests() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("db")).unwrap();
        db.c().batch_execute("DROP TABLE pairing").unwrap();
        let write = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| db.create_pairing("x", 1)));
        assert!(write.is_err());
        assert!(!db.device_exists("x"));
    }

    #[test]
    fn a_failed_transaction_is_rolled_back() {
        let d = db();
        d.c().batch_execute("ALTER TABLE updates RENAME TO gone").unwrap();
        let write = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| d.push_update("doc", b"x", 0)));
        assert!(write.is_err());
        d.c().batch_execute("ALTER TABLE gone RENAME TO updates").unwrap();
        assert_eq!(d.push_update("doc", b"x", 0), 1);
    }

    #[test]
    fn a_panic_in_a_transaction_is_rolled_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let first = Db::open(&path).unwrap();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            transaction(&mut first.c(), |_| -> QueryResult<()> { panic!("boom") })
        }));
        assert!(panicked.is_err());
        first.push_update("doc", b"x", 0);
        assert_eq!(Db::open(&path).unwrap().pull("doc", 0).seq, 1);
    }

    #[test]
    fn opens_a_database_made_by_rusqlite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync.db");
        std::fs::write(&path, include_bytes!("../tests/fixtures/rusqlite.db")).unwrap();
        let d = Db::open(&path).unwrap();
        assert_eq!(d.epoch(), "aaaaaaaaaaaaaaaa");
        assert_eq!(d.device_pubkey("dev1").as_deref(), Some("pubkey"));
        let device = &d.list_devices()[0];
        assert_eq!(
            (device.id.as_str(), device.name.as_str(), device.created, device.method.as_str()),
            ("dev1", "laptop", 10, "device_key")
        );
        assert_eq!(d.vault_get().unwrap().key_check, "check");
        let pulled = d.pull("doc", 0);
        assert_eq!(pulled.snapshot, Some(Snapshot { upto: 1, data: b"snap".to_vec() }));
        assert_eq!(pulled.updates, [Update { seq: 2, data: b"two".to_vec() }]);
        assert_eq!(d.list_versions("doc")[0].size, 4);
        let (rev, entries) = d.index_since(0);
        assert_eq!((rev, entries[0].deleted, entries[0].blob.clone()), (1, false, Some("1".repeat(64))));
        assert_eq!(d.blob_versions(&"a".repeat(32))[0].size, 7);
        assert_eq!(d.audit_since(0, 0, 10)[0].payload.as_deref(), Some("eA=="));
        assert_eq!(d.push_update("doc", b"three", 7), 3);
    }
}
