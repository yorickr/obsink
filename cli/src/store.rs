use std::path::Path;

use crate::keys;
use anyhow::{Context, Result, bail};
use obsink_protocol::ids::FileType;
use rusqlite::{Connection, OptionalExtension, params};

const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

pub const SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, PartialEq)]
pub struct FileRow {
    pub file: String,
    pub path: String,
    pub path_key: String,
    pub ftype: FileType,
    pub blob: Option<String>,
    pub deleted: bool,
    pub rev: i64,
    pub last_hash: Option<String>,
    pub mtime_ms: i64,
    pub size: i64,
    pub synced_blob: Option<String>,
    pub blob_pending: bool,
}

#[derive(Debug, Clone, Default)]
pub struct DocRow {
    pub state: Vec<u8>,
    pub seq: i64,
    pub acked: Vec<u8>,
    pub snap_upto: i64,
    pub dirty: bool,
    pub has_cursor: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictRow {
    pub file: String,
    pub other: String,
    pub orig_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pending {
    pub kind: String,
    pub file: String,
}

pub struct Store {
    db: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let db = Connection::open(path)
            .with_context(|| format!("cannot open state database {}", path.display()))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "NORMAL")?;
        db.busy_timeout(BUSY_TIMEOUT)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;
        let store = Store { db };
        match store.meta_get(keys::SCHEMA_VERSION)? {
            Some(value) => {
                let value: i64 = value.parse().unwrap_or(0);
                if value > SCHEMA_VERSION {
                    bail!(
                        "state database has schema version {value}, this obsink knows version {SCHEMA_VERSION}. Update obsink."
                    );
                }
            }
            None => store.meta_set(keys::SCHEMA_VERSION, &SCHEMA_VERSION.to_string())?,
        }
        store.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS files (
                file TEXT PRIMARY KEY, path TEXT NOT NULL, path_key TEXT NOT NULL, ftype TEXT NOT NULL,
                blob TEXT, deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
                last_hash TEXT, mtime_ms INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0,
                synced_blob TEXT, blob_pending INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS files_path_key ON files(path_key);
            CREATE TABLE IF NOT EXISTS docs (
                doc TEXT PRIMARY KEY, state BLOB NOT NULL, seq INTEGER, acked BLOB NOT NULL,
                snap_upto INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS pending (
                kind TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY (kind, file)
            );
            CREATE TABLE IF NOT EXISTS dirs (path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS old_copies (path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS conflicts (
                file TEXT PRIMARY KEY, other TEXT NOT NULL, orig_path TEXT NOT NULL
            );",
        )?;
        Ok(store)
    }

    pub fn atomic<T>(&self, work: impl FnOnce() -> Result<T>) -> Result<T> {
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        match work() {
            Ok(out) => {
                self.db.execute_batch("COMMIT")?;
                Ok(out)
            }
            Err(error) => {
                let _ = self.db.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    pub fn meta_get(&self, meta_key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM meta WHERE key=?1", [meta_key], |row| row.get(0))
            .optional()?)
    }

    pub fn meta_set(&self, meta_key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2",
            params![meta_key, value],
        )?;
        Ok(())
    }

    pub fn meta_int(&self, meta_key: &str) -> Result<i64> {
        Ok(self.meta_get(meta_key)?.and_then(|value| value.parse().ok()).unwrap_or(0))
    }

    // ---------- files ----------

    /// Returns None for a row with an unknown file type.
    fn row(record: &rusqlite::Row) -> rusqlite::Result<Option<FileRow>> {
        let Some(ftype) = FileType::parse(&record.get::<_, String>(3)?) else {
            return Ok(None);
        };
        Ok(Some(FileRow {
            file: record.get(0)?,
            path: record.get(1)?,
            path_key: record.get(2)?,
            ftype,
            blob: record.get(4)?,
            deleted: record.get::<_, i64>(5)? != 0,
            rev: record.get(6)?,
            last_hash: record.get(7)?,
            mtime_ms: record.get(8)?,
            size: record.get(9)?,
            synced_blob: record.get(10)?,
            blob_pending: record.get::<_, i64>(11)? != 0,
        }))
    }

    pub fn files(&self) -> Result<Vec<FileRow>> {
        let mut stmt = self.db.prepare(
            "SELECT file,path,path_key,ftype,blob,deleted,rev,last_hash,mtime_ms,size,synced_blob,blob_pending FROM files",
        )?;
        let rows = stmt
            .query_map([], Self::row)?
            .filter_map(Result::transpose)
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// The file ID and the type of each row that `files` skips.
    pub fn unknown_files(&self) -> Result<Vec<(String, String)>> {
        let mut stmt = self.db.prepare("SELECT file,ftype FROM files")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, String)>>>()?;
        Ok(rows
            .into_iter()
            .filter(|(_, ftype)| FileType::parse(ftype).is_none())
            .collect())
    }

    pub fn reset_file_revs(&self) -> Result<()> {
        self.db.execute("UPDATE files SET rev = 0", [])?;
        Ok(())
    }

    pub fn put_file(&self, row: &FileRow) -> Result<()> {
        self.db.execute(
            "INSERT INTO files(file,path,path_key,ftype,blob,deleted,rev,last_hash,mtime_ms,size,synced_blob,blob_pending)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(file) DO UPDATE SET path=?2,path_key=?3,ftype=?4,blob=?5,deleted=?6,rev=?7,last_hash=?8,
               mtime_ms=?9,size=?10,synced_blob=?11,blob_pending=?12",
            params![row.file, row.path, row.path_key, row.ftype.as_str(), row.blob, row.deleted as i64, row.rev, row.last_hash, row.mtime_ms, row.size, row.synced_blob, row.blob_pending as i64],
        )?;
        Ok(())
    }

    pub fn delete_file(&self, file: &str) -> Result<()> {
        self.db.execute("DELETE FROM files WHERE file=?1", [file])?;
        self.db.execute("DELETE FROM docs WHERE doc=?1", [file])?;
        self.db
            .execute("DELETE FROM pending WHERE file=?1", [file])?;
        Ok(())
    }

    // ---------- docs ----------

    pub fn del_doc(&self, doc: &str) -> Result<()> {
        self.db.execute("DELETE FROM docs WHERE doc=?1", [doc])?;
        Ok(())
    }

    pub fn doc(&self, doc: &str) -> Result<Option<DocRow>> {
        Ok(self
            .db
            .query_row(
                "SELECT state,seq,acked,snap_upto,dirty FROM docs WHERE doc=?1",
                [doc],
                |row| {
                    let seq: Option<i64> = row.get(1)?;
                    Ok(DocRow {
                        state: row.get(0)?,
                        seq: seq.unwrap_or(0),
                        has_cursor: seq.is_some(),
                        acked: row.get(2)?,
                        snap_upto: row.get(3)?,
                        dirty: row.get::<_, i64>(4)? != 0,
                    })
                },
            )
            .optional()?)
    }

    pub fn put_doc(&self, doc: &str, row: &DocRow) -> Result<()> {
        let seq: Option<i64> = row.has_cursor.then_some(row.seq);
        self.db.execute(
            "INSERT INTO docs(doc,state,seq,acked,snap_upto,dirty) VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(doc) DO UPDATE SET state=?2,seq=?3,acked=?4,snap_upto=?5,dirty=?6",
            params![doc, row.state, seq, row.acked, row.snap_upto, row.dirty as i64],
        )?;
        Ok(())
    }

    pub fn count_dirty_docs(&self) -> Result<i64> {
        Ok(self
            .db
            .query_row("SELECT COUNT(*) FROM docs WHERE dirty=1", [], |row| row.get(0))?)
    }

    pub fn dirty_docs(&self) -> Result<Vec<String>> {
        let mut stmt = self.db.prepare("SELECT doc FROM docs WHERE dirty=1")?;
        Ok(stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?)
    }

    // ---------- pending ----------

    pub fn add_pending(&self, kind: &str, file: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR IGNORE INTO pending(kind,file) VALUES(?1,?2)",
            params![kind, file],
        )?;
        Ok(())
    }

    pub fn del_pending(&self, kind: &str, file: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM pending WHERE kind=?1 AND file=?2",
            params![kind, file],
        )?;
        Ok(())
    }

    pub fn pending(&self, kind: &str) -> Result<Vec<String>> {
        let mut stmt = self
            .db
            .prepare("SELECT file FROM pending WHERE kind=?1 ORDER BY rowid")?;
        Ok(stmt
            .query_map([kind], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?)
    }

    pub fn count_pending(&self) -> Result<i64> {
        Ok(self
            .db
            .query_row("SELECT COUNT(*) FROM pending", [], |row| row.get(0))?)
    }

    // ---------- conflicts ----------

    pub fn add_conflict(&self, file: &str, other_file_id: &str, orig_path: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO conflicts(file,other,orig_path) VALUES(?1,?2,?3)
             ON CONFLICT(file) DO UPDATE SET other=?2,orig_path=?3",
            params![file, other_file_id, orig_path],
        )?;
        Ok(())
    }

    pub fn conflicts(&self) -> Result<Vec<ConflictRow>> {
        let mut stmt = self
            .db
            .prepare("SELECT file,other,orig_path FROM conflicts ORDER BY rowid")?;
        Ok(stmt
            .query_map([], |row| {
                Ok(ConflictRow {
                    file: row.get(0)?,
                    other: row.get(1)?,
                    orig_path: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Deletes the conflicts in which `file` is either side.
    pub fn del_conflicts_of(&self, file: &str) -> Result<()> {
        self.db
            .execute("DELETE FROM conflicts WHERE file=?1 OR other=?1", [file])?;
        Ok(())
    }

    // ---------- old copies ----------

    pub fn add_old_copy(&self, path: &str) -> Result<()> {
        self.db
            .execute("INSERT OR IGNORE INTO old_copies(path) VALUES(?1)", [path])?;
        Ok(())
    }

    pub fn del_old_copy(&self, path: &str) -> Result<()> {
        self.db
            .execute("DELETE FROM old_copies WHERE path=?1", [path])?;
        Ok(())
    }

    pub fn has_old_copy(&self, path: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM old_copies WHERE path=?1", [path], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn old_copies(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .db
            .prepare("SELECT path FROM old_copies ORDER BY path")?;
        Ok(stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    // ---------- dirs ----------

    pub fn add_dir(&self, path: &str) -> Result<()> {
        self.db
            .execute("INSERT OR IGNORE INTO dirs(path) VALUES(?1)", [path])?;
        Ok(())
    }

    pub fn has_dir(&self, path: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM dirs WHERE path=?1", [path], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn del_dir(&self, path: &str) -> Result<()> {
        self.db.execute("DELETE FROM dirs WHERE path=?1", [path])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str) -> FileRow {
        FileRow {
            file: id.into(),
            path: "a.md".into(),
            path_key: "k".into(),
            ftype: FileType::Note,
            blob: None,
            deleted: false,
            rev: 3,
            last_hash: Some("h".into()),
            mtime_ms: 5,
            size: 6,
            synced_blob: None,
            blob_pending: false,
        }
    }

    #[test]
    fn roundtrip_and_atomic_rollback() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(&d.path().join("s.db")).unwrap();
        s.put_file(&row("f1")).unwrap();
        assert_eq!(s.files().unwrap(), vec![row("f1")]);
        let r: Result<()> = s.atomic(|| {
            s.put_file(&row("f2"))?;
            bail!("boom")
        });
        assert!(r.is_err());
        assert_eq!(s.files().unwrap().len(), 1);
        s.put_doc(
            "f1",
            &DocRow {
                state: vec![1],
                seq: 4,
                acked: vec![0],
                snap_upto: 0,
                dirty: true,
                has_cursor: true,
            },
        )
        .unwrap();
        let dr = s.doc("f1").unwrap().unwrap();
        assert!(dr.dirty && dr.has_cursor && dr.seq == 4);
        s.add_pending(keys::PENDING_INDEX_PUT, "f1").unwrap();
        assert_eq!(s.pending(keys::PENDING_INDEX_PUT).unwrap(), ["f1"]);
    }

    #[test]
    fn file_type_roundtrip_and_unknown_type_is_skipped() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(&d.path().join("s.db")).unwrap();
        let canvas = FileRow {
            ftype: FileType::Canvas,
            ..row("f1")
        };
        s.put_file(&canvas).unwrap();
        s.put_file(&row("f2")).unwrap();
        s.db.execute("UPDATE files SET ftype='folder' WHERE file='f2'", [])
            .unwrap();
        assert_eq!(s.files().unwrap(), vec![canvas]);
        assert_eq!(s.unknown_files().unwrap(), [("f2".to_string(), "folder".to_string())]);
    }

    #[test]
    fn newer_schema_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("s.db");
        Store::open(&p)
            .unwrap()
            .meta_set(keys::SCHEMA_VERSION, "99")
            .unwrap();
        let e = Store::open(&p).err().unwrap().to_string();
        assert!(e.contains("schema version 99"), "{e}");
    }
}
