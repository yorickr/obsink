use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::frames::{
    AuditDevice, AuditKind, AuditRow, Entry, EntryType, RowKind, VersionInfo,
};
use obsink_protocol::ids::FileType;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

#[allow(clippy::min_ident_chars)]
pub struct Db(Mutex<Connection>);

fn doc_seq(connection: &Connection, doc: &str) -> i64 {
    connection.query_row(
        "SELECT seq FROM docseq WHERE doc_id = ?",
        params![doc],
        |row| row.get(0),
    )
    .optional()
    .unwrap()
    .unwrap_or(0)
}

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

pub struct PullResult {
    pub snapshot: Option<(i64, Vec<u8>)>,
    pub updates: Vec<(i64, Vec<u8>)>,
    pub seq: i64,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL, pubkey TEXT, created INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS pairing(code_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vault(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docseq(doc_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS updates(doc_id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(doc_id, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS snapshots(doc_id TEXT NOT NULL, upto INTEGER NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(doc_id, upto)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY, type TEXT NOT NULL, path_key TEXT NOT NULL, meta TEXT NOT NULL, blob TEXT, deleted INTEGER NOT NULL, rev INTEGER NOT NULL UNIQUE);
CREATE UNIQUE INDEX IF NOT EXISTS files_live_path ON files(path_key) WHERE deleted = 0;
CREATE TABLE IF NOT EXISTS blob_history(file TEXT NOT NULL, rev INTEGER NOT NULL, blob TEXT NOT NULL, meta TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(file, rev));
CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, created INTEGER NOT NULL, unref_since INTEGER);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, device TEXT NOT NULL, kind TEXT NOT NULL, doc TEXT, seq INTEGER, size INTEGER, payload BLOB);
CREATE INDEX IF NOT EXISTS audit_time ON audit(time);
";

fn random_epoch() -> String {
    hex::encode(rand::random::<[u8; 8]>())
}

impl Db {
    pub fn epoch(&self) -> String {
        self.c()
            .query_row("SELECT v FROM vault WHERE k = 'epoch'", [], |row| row.get(0))
            .unwrap()
    }

    pub fn new_epoch(&self) -> String {
        let epoch = random_epoch();
        self.c()
            .execute(
                "INSERT INTO vault VALUES('epoch', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1",
                params![epoch],
            )
            .unwrap();
        epoch
    }

    pub fn open(path: &Path) -> rusqlite::Result<Db> {
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        connection.execute_batch(SCHEMA)?;
        if connection.prepare("SELECT revoked FROM devices").is_err() {
            connection.execute("ALTER TABLE devices ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0", [])?;
        }
        connection.execute(
            "INSERT OR IGNORE INTO vault VALUES('epoch', ?)",
            params![random_epoch()],
        )?;
        Ok(Db(Mutex::new(connection)))
    }

    pub fn backup_to(&self, dest: &Path) -> rusqlite::Result<()> {
        let file = dest.join("sync.db");
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(dest.join("sync.db-wal"));
        let _ = std::fs::remove_file(dest.join("sync.db-shm"));
        self.c()
            .execute("VACUUM INTO ?", params![file.to_string_lossy()])?;
        std::fs::File::open(&file)
            .and_then(|handle| handle.sync_all())
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
    }

    #[allow(clippy::min_ident_chars)]
    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn create_pairing(&self, code_hash: &str, expires: i64) {
        self.c()
            .execute(
                "INSERT OR REPLACE INTO pairing VALUES(?,?)",
                params![code_hash, expires],
            )
            .unwrap();
    }

    pub fn consume_pairing(&self, code_hash: &str, now: i64) -> bool {
        let connection = self.c();
        connection.execute("DELETE FROM pairing WHERE expires < ?", params![now])
            .unwrap();
        connection.execute(
            "DELETE FROM pairing WHERE code_hash = ?",
            params![code_hash],
        )
        .unwrap()
            == 1
    }

    pub fn add_device(&self, id: &str, name: &str, pubkey: &str, now: i64) {
        self.c()
            .execute(
                "INSERT INTO devices(id, name, method, pubkey, created) VALUES(?,?,'device_key',?,?)",
                params![id, name, pubkey, now],
            )
            .unwrap();
    }

    /// Returns false for a revoked device.
    pub fn upsert_oidc_device(&self, id: &str, name: &str, now: i64) -> bool {
        self.c()
            .execute(
                "INSERT INTO devices(id, name, method, created) VALUES(?,?,'oidc',?) ON CONFLICT(id) DO UPDATE SET name = excluded.name WHERE revoked = 0",
                params![id, name, now],
            )
            .unwrap()
            == 1
    }

    pub fn device_pubkey(&self, id: &str) -> Option<String> {
        self.c()
            .query_row(
                "SELECT pubkey FROM devices WHERE id = ? AND revoked = 0",
                params![id],
                |row| row.get(0),
            )
            .optional()
            .unwrap()
            .flatten()
    }

    pub fn device_exists(&self, id: &str) -> bool {
        self.c()
            .query_row(
                "SELECT 1 FROM devices WHERE id = ? AND revoked = 0",
                params![id],
                |_| Ok(()),
            )
            .optional()
            .unwrap()
            .is_some()
    }

    /// Returns (id, name, created, method) for each device.
    pub fn list_devices(&self) -> Vec<(String, String, i64, String)> {
        let connection = self.c();
        let mut stmt = connection
            .prepare("SELECT id, name, created, method FROM devices WHERE revoked = 0 ORDER BY created, id")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    }

    pub fn revoke_device(&self, id: &str) -> bool {
        self.c()
            .execute("UPDATE devices SET revoked = 1 WHERE id = ? AND revoked = 0", params![id])
            .unwrap()
            == 1
    }

    pub fn device_name(&self, id: &str) -> Option<String> {
        self.c()
            .query_row("SELECT name FROM devices WHERE id = ?", params![id], |row| {
                row.get(0)
            })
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
        self.c()
            .execute(
                "INSERT INTO audit(time, device, kind, doc, seq, size, payload) VALUES(?,?,?,?,?,?,?)",
                params![now, device, kind.as_str(), doc, seq, size, payload],
            )
            .unwrap();
    }

    /// Deletes rows older than `retention_secs` and all but the newest `max_rows`.
    pub fn audit_prune(&self, now: i64, retention_secs: i64, max_rows: i64) -> usize {
        let connection = self.c();
        let old = connection
            .execute(
                "DELETE FROM audit WHERE time < ?",
                params![now - retention_secs],
            )
            .unwrap();
        let over = connection
            .execute(
                "DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?",
                params![max_rows.max(1)],
            )
            .unwrap();
        old + over
    }

    /// Returns the newest `limit` rows with `id > after`, oldest first.
    pub fn audit_since(&self, after: i64, since_time: i64, limit: i64) -> Vec<AuditRow> {
        let connection = self.c();
        let mut stmt = connection
            .prepare(
                "SELECT id, time, device, kind, doc, seq, size, payload FROM (SELECT * FROM audit WHERE id > ? AND time >= ? ORDER BY id DESC LIMIT ?) ORDER BY id",
            )
            .unwrap();
        stmt.query_map(params![after, since_time, limit], |row| {
            let payload: Option<Vec<u8>> = row.get(7)?;
            Ok(AuditRow {
                id: row.get(0)?,
                time: row.get(1)?,
                device: row.get(2)?,
                kind: row_kind(row.get(3)?),
                doc: row.get(4)?,
                seq: row.get(5)?,
                size: row.get(6)?,
                payload: payload.map(|path| B64.encode(path)),
            })
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
    }

    pub fn audit_devices(&self) -> Vec<AuditDevice> {
        self.list_devices()
            .into_iter()
            .map(|(id, name, _, _)| AuditDevice { id, name })
            .collect()
    }

    pub fn vault_get(&self) -> Option<Vault> {
        let connection = self.c();
        let get = |key: &str| -> Option<String> {
            connection.query_row("SELECT v FROM vault WHERE k = ?", params![key], |row| row.get(0))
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
        let mut connection = self.c();
        let transaction = connection.transaction().unwrap();
        let exists: i64 = transaction
            .query_row("SELECT COUNT(*) FROM vault WHERE k = 'salt'", [], |row| {
                row.get(0)
            })
            .unwrap();
        if exists > 0 {
            return false;
        }
        for (setting_name, setting_value) in [
            ("salt", &value.salt),
            ("kdf", &value.kdf),
            ("key_check", &value.key_check),
        ] {
            transaction.execute("INSERT INTO vault VALUES(?,?)", params![setting_name, setting_value])
                .unwrap();
        }
        transaction.commit().unwrap();
        true
    }

    pub fn push_update(&self, doc: &str, data: &[u8], now: i64) -> i64 {
        let mut connection = self.c();
        let transaction = connection.transaction().unwrap();
        let seq = doc_seq(&transaction, doc) + 1;
        transaction.execute(
            "INSERT OR REPLACE INTO docseq VALUES(?,?)",
            params![doc, seq],
        )
        .unwrap();
        transaction.execute(
            "INSERT INTO updates VALUES(?,?,?,?)",
            params![doc, seq, data, now],
        )
        .unwrap();
        transaction.commit().unwrap();
        seq
    }

    pub fn pull(&self, doc: &str, after: i64) -> PullResult {
        let mut connection = self.c();
        let transaction = connection.transaction().unwrap();
        let seq = doc_seq(&transaction, doc);
        let snap: Option<(i64, Vec<u8>)> = transaction
            .query_row(
                "SELECT upto, data FROM snapshots WHERE doc_id = ? ORDER BY upto DESC LIMIT 1",
                params![doc],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap();
        let snapshot = snap.filter(|(upto, _)| after < *upto);
        let from = snapshot.as_ref().map(|chosen| chosen.0).unwrap_or(after).max(after);
        let mut stmt = transaction
            .prepare("SELECT seq, data FROM updates WHERE doc_id = ? AND seq > ? ORDER BY seq")
            .unwrap();
        let updates = stmt
            .query_map(params![doc, from], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        drop(stmt);
        PullResult {
            snapshot,
            updates,
            seq,
        }
    }

    pub fn put_snapshot(
        &self,
        doc: &str,
        upto: i64,
        data: &[u8],
        now: i64,
        retention: i64,
    ) -> Result<(), &'static str> {
        let mut connection = self.c();
        let transaction = connection.transaction().unwrap();
        let cur = doc_seq(&transaction, doc);
        if upto < 1 || upto > cur {
            return Err("snapshot beyond log");
        }
        let latest: i64 = transaction
            .query_row(
                "SELECT COALESCE(MAX(upto), 0) FROM snapshots WHERE doc_id = ?",
                params![doc],
                |row| row.get(0),
            )
            .unwrap();
        if upto <= latest {
            return Ok(());
        }
        transaction.execute(
            "INSERT INTO snapshots VALUES(?,?,?,?)",
            params![doc, upto, data, now],
        )
        .unwrap();
        transaction.execute(
            "DELETE FROM updates WHERE doc_id = ? AND seq <= ?",
            params![doc, upto],
        )
        .unwrap();
        transaction.execute(
            "DELETE FROM snapshots WHERE doc_id = ?1 AND upto NOT IN (SELECT upto FROM snapshots WHERE doc_id = ?1 ORDER BY upto DESC LIMIT ?2)",
            params![doc, retention.max(1)],
        )
        .unwrap();
        transaction.commit().unwrap();
        Ok(())
    }

    pub fn list_versions(&self, doc: &str) -> Vec<VersionInfo> {
        let connection = self.c();
        let mut stmt = connection
            .prepare(
                "SELECT upto, created, length(data) FROM snapshots WHERE doc_id = ? ORDER BY upto",
            )
            .unwrap();
        stmt.query_map(params![doc], |row| {
            Ok(VersionInfo {
                upto: row.get(0)?,
                created: row.get(1)?,
                size: row.get(2)?,
            })
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
    }

    pub fn get_snapshot(&self, doc: &str, upto: i64) -> Option<Vec<u8>> {
        self.c()
            .query_row(
                "SELECT data FROM snapshots WHERE doc_id = ? AND upto = ?",
                params![doc, upto],
                |row| row.get(0),
            )
            .optional()
            .unwrap()
    }

    pub fn index_rev(&self) -> i64 {
        self.c()
            .query_row("SELECT COALESCE(MAX(rev), 0) FROM files", [], |row| row.get(0))
            .unwrap()
    }

    pub fn index_put(&self, entry: &Entry, now: i64) -> Result<Entry, PutError> {
        let mut connection = self.c();
        let transaction = connection.transaction().unwrap();
        let existing: Option<(String, Option<String>)> = transaction
            .query_row(
                "SELECT type, blob FROM files WHERE file = ?",
                params![entry.file],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap();
        let existing_kind = existing.as_ref().and_then(|(kind, _)| FileType::parse(kind));
        check_index_entry(&transaction, entry, existing_kind)?;
        let rev: i64 = transaction
            .query_row("SELECT COALESCE(MAX(rev), 0) + 1 FROM files", [], |row| {
                row.get(0)
            })
            .unwrap();
        transaction.execute(
            "INSERT INTO files VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(file) DO UPDATE SET type=?2, path_key=?3, meta=?4, blob=?5, deleted=?6, rev=?7",
            params![entry.file, entry.kind.as_str(), entry.path_key, entry.meta, entry.blob, entry.deleted as i64, rev],
        )
        .unwrap();
        if let Some(content_hash) = &entry.blob {
            let old = existing.and_then(|(_, existing_blob)| existing_blob);
            if old.as_ref() != Some(content_hash) {
                transaction.execute(
                    "INSERT INTO blob_history VALUES(?1,?2,?3,?4,?5)",
                    params![entry.file, rev, content_hash, entry.meta, now],
                )
                .unwrap();
            }
        }
        transaction.commit().unwrap();
        let mut out = entry.clone();
        out.rev = Some(rev);
        Ok(out)
    }

    pub fn index_since(&self, after: i64) -> (i64, Vec<Entry>) {
        let connection = self.c();
        let mut stmt = connection
            .prepare("SELECT file, type, path_key, meta, blob, deleted, rev FROM files WHERE rev > ? ORDER BY rev")
            .unwrap();
        let entries: Vec<Entry> = stmt
            .query_map(params![after], |row| {
                Ok(Entry {
                    file: row.get(0)?,
                    kind: entry_type(row.get(1)?),
                    path_key: row.get(2)?,
                    meta: row.get(3)?,
                    blob: row.get(4)?,
                    deleted: row.get::<_, i64>(5)? != 0,
                    rev: Some(row.get(6)?),
                })
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        let rev = entries.last().and_then(|entry| entry.rev).unwrap_or_else(|| {
            connection.query_row("SELECT COALESCE(MAX(rev), 0) FROM files", [], |row| row.get(0))
                .unwrap()
        });
        (rev, entries)
    }

    pub fn record_blob(&self, content_hash: &str, size: i64, now: i64) {
        self.c()
            .execute(
                "INSERT INTO blobs VALUES(?,?,?,NULL) ON CONFLICT(hash) DO UPDATE SET unref_since = NULL",
                params![content_hash, size, now],
            )
            .unwrap();
    }

    pub fn blob_size(&self, content_hash: &str) -> Option<i64> {
        self.c()
            .query_row(
                "SELECT size FROM blobs WHERE hash = ?",
                params![content_hash],
                |row| row.get(0),
            )
            .ok()
    }

    pub fn blob_versions(&self, file: &str) -> Vec<BlobVersion> {
        let connection = self.c();
        let mut stmt = connection
            .prepare("SELECT h.rev, h.blob, h.meta, h.created, b.size FROM blob_history h JOIN blobs b ON b.hash = h.blob WHERE h.file = ? ORDER BY h.rev DESC")
            .unwrap();
        stmt.query_map(params![file], |row| {
            Ok(BlobVersion {
                rev: row.get(0)?,
                blob: row.get(1)?,
                meta: row.get(2)?,
                created: row.get(3)?,
                size: row.get(4)?,
            })
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
    }

    pub fn forget_blobs(&self, hashes: &[String]) {
        let connection = self.c();
        for content_hash in hashes {
            connection.execute("DELETE FROM blobs WHERE hash = ?", params![content_hash])
                .unwrap();
            connection.execute("DELETE FROM blob_history WHERE blob = ?", params![content_hash])
                .unwrap();
        }
    }

    pub fn gc_blobs(&self, now: i64, retention_secs: i64) -> Vec<String> {
        let connection = self.c();
        let referenced: HashSet<String> = connection
            .prepare("SELECT blob FROM files WHERE deleted = 0 AND blob IS NOT NULL")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        let all: Vec<(String, Option<i64>, i64)> = connection
            .prepare("SELECT hash, unref_since, created FROM blobs")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        let mut dead = Vec::new();
        for (content_hash, since, created) in all {
            let young = now - created < BLOB_GRACE_SECS;
            if referenced.contains(&content_hash) {
                if since.is_some() {
                    connection.execute(
                        "UPDATE blobs SET unref_since = NULL WHERE hash = ?",
                        params![content_hash],
                    )
                    .unwrap();
                }
                continue;
            }
            match since {
                None => {
                    connection.execute(
                        "UPDATE blobs SET unref_since = ? WHERE hash = ?",
                        params![now, content_hash],
                    )
                    .unwrap();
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
    txn: &rusqlite::Transaction,
    entry: &Entry,
    existing_kind: Option<FileType>,
) -> Result<(), PutError> {
    let allowed = |from| matches!(entry.kind, EntryType::Known(to) if type_change_allowed(from, to));
    if existing_kind.is_some_and(|from| !allowed(from)) {
        return Err(PutError::Invalid("type is immutable"));
    }
    if let Some(content_hash) = &entry.blob {
        let known: Option<i64> = txn
            .query_row("SELECT size FROM blobs WHERE hash = ?", params![content_hash], |row| {
                row.get(0)
            })
            .optional()
            .unwrap();
        if known.is_none() {
            return Err(PutError::Invalid("blob not uploaded"));
        }
        txn.execute(
            "UPDATE blobs SET unref_since = NULL WHERE hash = ?",
            params![content_hash],
        )
        .unwrap();
    }
    if !entry.deleted {
        let other: Option<String> = txn
            .query_row(
                "SELECT file FROM files WHERE path_key = ? AND deleted = 0 AND file != ?",
                params![entry.path_key, entry.file],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        if let Some(file) = other {
            return Err(PutError::Conflict(file));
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

    #[test]
    fn open_uses_full_synchronous() {
        let d = db();
        let v: i64 = d
            .c()
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, 2);
    }

    #[test]
    fn seq_survives_compaction() {
        let d = db();
        for i in 0..5u8 {
            assert_eq!(d.push_update("doc", &[i], 0), i as i64 + 1);
        }
        d.put_snapshot("doc", 3, b"snap", 0, 20).unwrap();
        let p = d.pull("doc", 0);
        assert_eq!(p.snapshot.unwrap().0, 3);
        assert_eq!(
            p.updates.iter().map(|u| u.0).collect::<Vec<_>>(),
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
            d.c()
                .query_row(
                    "SELECT unref_since FROM blobs WHERE hash = ?",
                    params![h],
                    |r| r.get(0),
                )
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
        db.c().execute("DROP TABLE pairing", []).unwrap();
        let write = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| db.create_pairing("x", 1)));
        assert!(write.is_err());
        assert!(!db.device_exists("x"));
    }
}
