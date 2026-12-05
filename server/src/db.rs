use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::frames::{AuditDevice, AuditRow, Entry, VersionInfo};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Mutex;

pub struct Db(Mutex<Connection>);

fn doc_seq(c: &Connection, doc: &str) -> i64 {
    c.query_row(
        "SELECT seq FROM docseq WHERE doc_id = ?",
        params![doc],
        |r| r.get(0),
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
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL, pubkey TEXT, created INTEGER NOT NULL);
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
            .query_row("SELECT v FROM vault WHERE k = 'epoch'", [], |r| r.get(0))
            .unwrap()
    }

    pub fn new_epoch(&self) -> String {
        let e = random_epoch();
        self.c()
            .execute(
                "INSERT INTO vault VALUES('epoch', ?1) ON CONFLICT(k) DO UPDATE SET v = ?1",
                params![e],
            )
            .unwrap();
        e
    }

    pub fn open(path: &Path) -> rusqlite::Result<Db> {
        let c = Connection::open(path)?;
        c.pragma_update(None, "journal_mode", "WAL")?;
        c.pragma_update(None, "synchronous", "FULL")?;
        c.execute_batch(SCHEMA)?;
        c.execute(
            "INSERT OR IGNORE INTO vault VALUES('epoch', ?)",
            params![random_epoch()],
        )?;
        Ok(Db(Mutex::new(c)))
    }

    pub fn backup_to(&self, dest: &Path) -> rusqlite::Result<()> {
        let file = dest.join("sync.db");
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(dest.join("sync.db-wal"));
        let _ = std::fs::remove_file(dest.join("sync.db-shm"));
        self.c()
            .execute("VACUUM INTO ?", params![file.to_string_lossy()])?;
        std::fs::File::open(&file)
            .and_then(|f| f.sync_all())
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
    }

    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap()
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
        let c = self.c();
        c.execute("DELETE FROM pairing WHERE expires < ?", params![now])
            .unwrap();
        c.execute(
            "DELETE FROM pairing WHERE code_hash = ?",
            params![code_hash],
        )
        .unwrap()
            == 1
    }

    pub fn clear_pairings(&self) {
        self.c().execute("DELETE FROM pairing", []).unwrap();
    }

    pub fn add_device(&self, id: &str, name: &str, pubkey: &str, now: i64) {
        self.c()
            .execute(
                "INSERT INTO devices VALUES(?,?,'device_key',?,?)",
                params![id, name, pubkey, now],
            )
            .unwrap();
    }

    pub fn upsert_oidc_device(&self, id: &str, name: &str, now: i64) {
        self.c()
            .execute(
                "INSERT INTO devices VALUES(?,?,'oidc',NULL,?) ON CONFLICT(id) DO UPDATE SET name = excluded.name",
                params![id, name, now],
            )
            .unwrap();
    }

    pub fn device_pubkey(&self, id: &str) -> Option<String> {
        self.c()
            .query_row(
                "SELECT pubkey FROM devices WHERE id = ?",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .unwrap()
            .flatten()
    }

    pub fn device_exists(&self, id: &str) -> bool {
        self.c()
            .query_row(
                "SELECT 1 FROM devices WHERE id = ?",
                params![id],
                |_| Ok(()),
            )
            .optional()
            .unwrap()
            .is_some()
    }

    /// Returns (id, name, created, method) for each device.
    pub fn list_devices(&self) -> Vec<(String, String, i64, String)> {
        let c = self.c();
        let mut st = c
            .prepare("SELECT id, name, created, method FROM devices ORDER BY created, id")
            .unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    pub fn delete_device(&self, id: &str) -> bool {
        self.c()
            .execute("DELETE FROM devices WHERE id = ?", params![id])
            .unwrap()
            == 1
    }

    pub fn device_name(&self, id: &str) -> Option<String> {
        self.c()
            .query_row("SELECT name FROM devices WHERE id = ?", params![id], |r| {
                r.get(0)
            })
            .optional()
            .unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn audit_add(
        &self,
        now: i64,
        device: &str,
        kind: &str,
        doc: Option<&str>,
        seq: Option<i64>,
        size: Option<i64>,
        payload: Option<&[u8]>,
    ) {
        self.c()
            .execute(
                "INSERT INTO audit(time, device, kind, doc, seq, size, payload) VALUES(?,?,?,?,?,?,?)",
                params![now, device, kind, doc, seq, size, payload],
            )
            .unwrap();
    }

    /// Deletes rows older than `retention_secs` and all but the newest `max_rows`.
    pub fn audit_prune(&self, now: i64, retention_secs: i64, max_rows: i64) -> usize {
        let c = self.c();
        let old = c
            .execute(
                "DELETE FROM audit WHERE time < ?",
                params![now - retention_secs],
            )
            .unwrap();
        let over = c
            .execute(
                "DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?",
                params![max_rows.max(1)],
            )
            .unwrap();
        old + over
    }

    /// Returns the newest `limit` rows with `id > after`, oldest first.
    pub fn audit_since(&self, after: i64, since_time: i64, limit: i64) -> Vec<AuditRow> {
        let c = self.c();
        let mut st = c
            .prepare(
                "SELECT id, time, device, kind, doc, seq, size, payload FROM (SELECT * FROM audit WHERE id > ? AND time >= ? ORDER BY id DESC LIMIT ?) ORDER BY id",
            )
            .unwrap();
        st.query_map(params![after, since_time, limit], |r| {
            let payload: Option<Vec<u8>> = r.get(7)?;
            Ok(AuditRow {
                id: r.get(0)?,
                time: r.get(1)?,
                device: r.get(2)?,
                kind: r.get(3)?,
                doc: r.get(4)?,
                seq: r.get(5)?,
                size: r.get(6)?,
                payload: payload.map(|p| B64.encode(p)),
            })
        })
        .unwrap()
        .map(|r| r.unwrap())
        .collect()
    }

    pub fn audit_devices(&self) -> Vec<AuditDevice> {
        self.list_devices()
            .into_iter()
            .map(|(id, name, _, _)| AuditDevice { id, name })
            .collect()
    }

    pub fn vault_get(&self) -> Option<Vault> {
        let c = self.c();
        let get = |k: &str| -> Option<String> {
            c.query_row("SELECT v FROM vault WHERE k = ?", params![k], |r| r.get(0))
                .optional()
                .unwrap()
        };
        Some(Vault {
            salt: get("salt")?,
            kdf: get("kdf")?,
            key_check: get("key_check")?,
        })
    }

    pub fn vault_init(&self, v: &Vault) -> bool {
        let mut c = self.c();
        let tx = c.transaction().unwrap();
        let exists: i64 = tx
            .query_row("SELECT COUNT(*) FROM vault WHERE k = 'salt'", [], |r| {
                r.get(0)
            })
            .unwrap();
        if exists > 0 {
            return false;
        }
        for (k, val) in [
            ("salt", &v.salt),
            ("kdf", &v.kdf),
            ("key_check", &v.key_check),
        ] {
            tx.execute("INSERT INTO vault VALUES(?,?)", params![k, val])
                .unwrap();
        }
        tx.commit().unwrap();
        true
    }

    pub fn push_update(&self, doc: &str, data: &[u8], now: i64) -> i64 {
        let mut c = self.c();
        let tx = c.transaction().unwrap();
        let seq = doc_seq(&tx, doc) + 1;
        tx.execute(
            "INSERT OR REPLACE INTO docseq VALUES(?,?)",
            params![doc, seq],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO updates VALUES(?,?,?,?)",
            params![doc, seq, data, now],
        )
        .unwrap();
        tx.commit().unwrap();
        seq
    }

    pub fn pull(&self, doc: &str, after: i64) -> PullResult {
        let mut c = self.c();
        let tx = c.transaction().unwrap();
        let seq = doc_seq(&tx, doc);
        let snap: Option<(i64, Vec<u8>)> = tx
            .query_row(
                "SELECT upto, data FROM snapshots WHERE doc_id = ? ORDER BY upto DESC LIMIT 1",
                params![doc],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .unwrap();
        let snapshot = snap.filter(|(upto, _)| after < *upto);
        let from = snapshot.as_ref().map(|s| s.0).unwrap_or(after).max(after);
        let mut st = tx
            .prepare("SELECT seq, data FROM updates WHERE doc_id = ? AND seq > ? ORDER BY seq")
            .unwrap();
        let updates = st
            .query_map(params![doc, from], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        drop(st);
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
        let mut c = self.c();
        let tx = c.transaction().unwrap();
        let cur = doc_seq(&tx, doc);
        if upto < 1 || upto > cur {
            return Err("snapshot beyond log");
        }
        let latest: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(upto), 0) FROM snapshots WHERE doc_id = ?",
                params![doc],
                |r| r.get(0),
            )
            .unwrap();
        if upto <= latest {
            return Ok(());
        }
        tx.execute(
            "INSERT INTO snapshots VALUES(?,?,?,?)",
            params![doc, upto, data, now],
        )
        .unwrap();
        tx.execute(
            "DELETE FROM updates WHERE doc_id = ? AND seq <= ?",
            params![doc, upto],
        )
        .unwrap();
        tx.execute(
            "DELETE FROM snapshots WHERE doc_id = ?1 AND upto NOT IN (SELECT upto FROM snapshots WHERE doc_id = ?1 ORDER BY upto DESC LIMIT ?2)",
            params![doc, retention.max(1)],
        )
        .unwrap();
        tx.commit().unwrap();
        Ok(())
    }

    pub fn list_versions(&self, doc: &str) -> Vec<VersionInfo> {
        let c = self.c();
        let mut st = c
            .prepare(
                "SELECT upto, created, length(data) FROM snapshots WHERE doc_id = ? ORDER BY upto",
            )
            .unwrap();
        st.query_map(params![doc], |r| {
            Ok(VersionInfo {
                upto: r.get(0)?,
                created: r.get(1)?,
                size: r.get(2)?,
            })
        })
        .unwrap()
        .map(|r| r.unwrap())
        .collect()
    }

    pub fn get_snapshot(&self, doc: &str, upto: i64) -> Option<Vec<u8>> {
        self.c()
            .query_row(
                "SELECT data FROM snapshots WHERE doc_id = ? AND upto = ?",
                params![doc, upto],
                |r| r.get(0),
            )
            .optional()
            .unwrap()
    }

    pub fn index_rev(&self) -> i64 {
        self.c()
            .query_row("SELECT COALESCE(MAX(rev), 0) FROM files", [], |r| r.get(0))
            .unwrap()
    }

    pub fn index_put(&self, e: &Entry, now: i64) -> Result<Entry, PutError> {
        let mut c = self.c();
        let tx = c.transaction().unwrap();
        let existing: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT type, blob FROM files WHERE file = ?",
                params![e.file],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .unwrap();
        if existing.as_ref().is_some_and(|(t, _)| *t != e.kind) {
            return Err(PutError::Invalid("type is immutable"));
        }
        if let Some(h) = &e.blob {
            let known: Option<i64> = tx
                .query_row("SELECT size FROM blobs WHERE hash = ?", params![h], |r| {
                    r.get(0)
                })
                .optional()
                .unwrap();
            if known.is_none() {
                return Err(PutError::Invalid("blob not uploaded"));
            }
            tx.execute(
                "UPDATE blobs SET unref_since = NULL WHERE hash = ?",
                params![h],
            )
            .unwrap();
        }
        if !e.deleted {
            let other: Option<String> = tx
                .query_row(
                    "SELECT file FROM files WHERE path_key = ? AND deleted = 0 AND file != ?",
                    params![e.path_key, e.file],
                    |r| r.get(0),
                )
                .optional()
                .unwrap();
            if let Some(f) = other {
                return Err(PutError::Conflict(f));
            }
        }
        let rev: i64 = tx
            .query_row("SELECT COALESCE(MAX(rev), 0) + 1 FROM files", [], |r| {
                r.get(0)
            })
            .unwrap();
        tx.execute(
            "INSERT INTO files VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(file) DO UPDATE SET path_key=?3, meta=?4, blob=?5, deleted=?6, rev=?7",
            params![e.file, e.kind, e.path_key, e.meta, e.blob, e.deleted as i64, rev],
        )
        .unwrap();
        if let Some(h) = &e.blob {
            let old = existing.and_then(|(_, b)| b);
            if old.as_ref() != Some(h) {
                tx.execute(
                    "INSERT INTO blob_history VALUES(?1,?2,?3,?4,?5)",
                    params![e.file, rev, h, e.meta, now],
                )
                .unwrap();
            }
        }
        tx.commit().unwrap();
        let mut out = e.clone();
        out.rev = Some(rev);
        Ok(out)
    }

    pub fn index_since(&self, after: i64) -> (i64, Vec<Entry>) {
        let c = self.c();
        let mut st = c
            .prepare("SELECT file, type, path_key, meta, blob, deleted, rev FROM files WHERE rev > ? ORDER BY rev")
            .unwrap();
        let entries: Vec<Entry> = st
            .query_map(params![after], |r| {
                Ok(Entry {
                    file: r.get(0)?,
                    kind: r.get(1)?,
                    path_key: r.get(2)?,
                    meta: r.get(3)?,
                    blob: r.get(4)?,
                    deleted: r.get::<_, i64>(5)? != 0,
                    rev: Some(r.get(6)?),
                })
            })
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let rev = entries.last().and_then(|e| e.rev).unwrap_or_else(|| {
            c.query_row("SELECT COALESCE(MAX(rev), 0) FROM files", [], |r| r.get(0))
                .unwrap()
        });
        (rev, entries)
    }

    pub fn record_blob(&self, hash: &str, size: i64, now: i64) {
        self.c()
            .execute(
                "INSERT INTO blobs VALUES(?,?,?,NULL) ON CONFLICT(hash) DO UPDATE SET unref_since = NULL",
                params![hash, size, now],
            )
            .unwrap();
    }

    pub fn blob_size(&self, hash: &str) -> Option<i64> {
        self.c()
            .query_row(
                "SELECT size FROM blobs WHERE hash = ?",
                params![hash],
                |r| r.get(0),
            )
            .ok()
    }

    pub fn blob_versions(&self, file: &str) -> Vec<BlobVersion> {
        let c = self.c();
        let mut st = c
            .prepare("SELECT h.rev, h.blob, h.meta, h.created, b.size FROM blob_history h JOIN blobs b ON b.hash = h.blob WHERE h.file = ? ORDER BY h.rev DESC")
            .unwrap();
        st.query_map(params![file], |r| {
            Ok(BlobVersion {
                rev: r.get(0)?,
                blob: r.get(1)?,
                meta: r.get(2)?,
                created: r.get(3)?,
                size: r.get(4)?,
            })
        })
        .unwrap()
        .map(|r| r.unwrap())
        .collect()
    }

    pub fn forget_blobs(&self, hashes: &[String]) {
        let c = self.c();
        for h in hashes {
            c.execute("DELETE FROM blobs WHERE hash = ?", params![h])
                .unwrap();
            c.execute("DELETE FROM blob_history WHERE blob = ?", params![h])
                .unwrap();
        }
    }

    pub fn gc_blobs(&self, now: i64, retention_secs: i64) -> Vec<String> {
        let c = self.c();
        let referenced: HashSet<String> = c
            .prepare("SELECT blob FROM files WHERE deleted = 0 AND blob IS NOT NULL")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let all: Vec<(String, Option<i64>, i64)> = c
            .prepare("SELECT hash, unref_since, created FROM blobs")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        let mut dead = Vec::new();
        for (hash, since, created) in all {
            let young = now - created < BLOB_GRACE_SECS;
            if referenced.contains(&hash) {
                if since.is_some() {
                    c.execute(
                        "UPDATE blobs SET unref_since = NULL WHERE hash = ?",
                        params![hash],
                    )
                    .unwrap();
                }
                continue;
            }
            match since {
                None => {
                    c.execute(
                        "UPDATE blobs SET unref_since = ? WHERE hash = ?",
                        params![now, hash],
                    )
                    .unwrap();
                    if retention_secs <= 0 && !young {
                        dead.push(hash);
                    }
                }
                Some(s) if now - s >= retention_secs && !young => dead.push(hash),
                _ => {}
            }
        }
        dead
    }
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

    fn entry(file: &str, key: &str, deleted: bool) -> Entry {
        Entry {
            file: file.repeat(32),
            kind: "note".into(),
            path_key: key.repeat(64),
            meta: "AA==".into(),
            blob: None,
            deleted,
            rev: None,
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
    fn audit_prunes_by_age_and_rows() {
        let d = db();
        for t in [10, 20, 30, 40, 50] {
            d.audit_add(t, "dev", "push", Some("doc"), Some(t), Some(1), None);
        }
        assert_eq!(d.audit_prune(60, 35, 100), 2);
        let ids: Vec<i64> = d.audit_since(0, 0, 100).iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![3, 4, 5]);
        assert_eq!(d.audit_prune(60, 1000, 2), 1);
        let ids: Vec<i64> = d.audit_since(0, 0, 100).iter().map(|r| r.id).collect();
        assert_eq!(ids, vec![4, 5]);
        d.audit_add(70, "dev", "push", None, None, None, None);
        assert_eq!(d.audit_since(0, 0, 100).last().unwrap().id, 6);
    }

    #[test]
    fn audit_since_returns_newest_rows() {
        let d = db();
        for t in 1..=5 {
            d.audit_add(t, "dev", "connect", None, None, None, Some(b"x"));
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
        let h1 = "1".repeat(64);
        let h2 = "2".repeat(64);
        let g = BLOB_GRACE_SECS;
        d.record_blob(&h1, 1, 0);
        d.record_blob(&h2, 1, 0);
        let mut e = entry("a", "1", false);
        e.kind = "blob".into();
        e.blob = Some(h1.clone());
        d.index_put(&e, 0).ok().unwrap();
        assert!(d.gc_blobs(g + 100, 50).is_empty());
        assert!(d.gc_blobs(g + 120, 50).is_empty());
        assert_eq!(d.gc_blobs(g + 200, 50), vec![h2.clone()]);
        d.forget_blobs(&[h2]);
        e.deleted = true;
        d.index_put(&e, 0).ok().unwrap();
        assert!(d.gc_blobs(g + 300, 50).is_empty());
        assert_eq!(d.gc_blobs(g + 400, 50), vec![h1]);
    }

    #[test]
    fn index_put_rejects_unknown_blob() {
        let d = db();
        let mut e = entry("a", "1", false);
        e.kind = "blob".into();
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
        e.kind = "blob".into();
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
        e.kind = "blob".into();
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
        e.kind = "blob".into();
        for h in [&a, &b] {
            e.blob = Some(h.clone());
            d.index_put(&e, 0).ok().unwrap();
        }
        d.forget_blobs(&[a]);
        let v = d.blob_versions(&e.file);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].blob, b);
    }
}
