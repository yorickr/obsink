use std::path::Path;

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};

pub const SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, PartialEq)]
pub struct FileRow {
    pub file: String,
    pub path: String,
    pub path_key: String,
    pub ftype: String,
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
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )?;
        let s = Store { db };
        match s.meta_get("schema_version")? {
            Some(v) => {
                let v: i64 = v.parse().unwrap_or(0);
                if v > SCHEMA_VERSION {
                    bail!(
                        "state database has schema version {v}, this obsink knows version {SCHEMA_VERSION}. Update obsink."
                    );
                }
            }
            None => s.meta_set("schema_version", &SCHEMA_VERSION.to_string())?,
        }
        s.db.execute_batch(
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
        Ok(s)
    }

    pub fn atomic<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        match f() {
            Ok(v) => {
                self.db.execute_batch("COMMIT")?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.db.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn meta_get(&self, k: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM meta WHERE key=?1", [k], |r| r.get(0))
            .optional()?)
    }

    pub fn meta_set(&self, k: &str, v: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=?2",
            params![k, v],
        )?;
        Ok(())
    }

    pub fn meta_int(&self, k: &str) -> Result<i64> {
        Ok(self.meta_get(k)?.and_then(|v| v.parse().ok()).unwrap_or(0))
    }

    // ---------- files ----------

    fn row(r: &rusqlite::Row) -> rusqlite::Result<FileRow> {
        Ok(FileRow {
            file: r.get(0)?,
            path: r.get(1)?,
            path_key: r.get(2)?,
            ftype: r.get(3)?,
            blob: r.get(4)?,
            deleted: r.get::<_, i64>(5)? != 0,
            rev: r.get(6)?,
            last_hash: r.get(7)?,
            mtime_ms: r.get(8)?,
            size: r.get(9)?,
            synced_blob: r.get(10)?,
            blob_pending: r.get::<_, i64>(11)? != 0,
        })
    }

    pub fn files(&self) -> Result<Vec<FileRow>> {
        let mut st = self.db.prepare(
            "SELECT file,path,path_key,ftype,blob,deleted,rev,last_hash,mtime_ms,size,synced_blob,blob_pending FROM files",
        )?;
        let rows = st
            .query_map([], Self::row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn reset_file_revs(&self) -> Result<()> {
        self.db.execute("UPDATE files SET rev = 0", [])?;
        Ok(())
    }

    pub fn put_file(&self, f: &FileRow) -> Result<()> {
        self.db.execute(
            "INSERT INTO files(file,path,path_key,ftype,blob,deleted,rev,last_hash,mtime_ms,size,synced_blob,blob_pending)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
             ON CONFLICT(file) DO UPDATE SET path=?2,path_key=?3,ftype=?4,blob=?5,deleted=?6,rev=?7,last_hash=?8,
               mtime_ms=?9,size=?10,synced_blob=?11,blob_pending=?12",
            params![f.file, f.path, f.path_key, f.ftype, f.blob, f.deleted as i64, f.rev, f.last_hash, f.mtime_ms, f.size, f.synced_blob, f.blob_pending as i64],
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

    pub fn doc(&self, doc: &str) -> Result<Option<DocRow>> {
        Ok(self
            .db
            .query_row(
                "SELECT state,seq,acked,snap_upto,dirty FROM docs WHERE doc=?1",
                [doc],
                |r| {
                    let seq: Option<i64> = r.get(1)?;
                    Ok(DocRow {
                        state: r.get(0)?,
                        seq: seq.unwrap_or(0),
                        has_cursor: seq.is_some(),
                        acked: r.get(2)?,
                        snap_upto: r.get(3)?,
                        dirty: r.get::<_, i64>(4)? != 0,
                    })
                },
            )
            .optional()?)
    }

    pub fn put_doc(&self, doc: &str, d: &DocRow) -> Result<()> {
        let seq: Option<i64> = d.has_cursor.then_some(d.seq);
        self.db.execute(
            "INSERT INTO docs(doc,state,seq,acked,snap_upto,dirty) VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(doc) DO UPDATE SET state=?2,seq=?3,acked=?4,snap_upto=?5,dirty=?6",
            params![doc, d.state, seq, d.acked, d.snap_upto, d.dirty as i64],
        )?;
        Ok(())
    }

    pub fn count_dirty_docs(&self) -> Result<i64> {
        Ok(self
            .db
            .query_row("SELECT COUNT(*) FROM docs WHERE dirty=1", [], |r| r.get(0))?)
    }

    pub fn dirty_docs(&self) -> Result<Vec<String>> {
        let mut st = self.db.prepare("SELECT doc FROM docs WHERE dirty=1")?;
        Ok(st
            .query_map([], |r| r.get(0))?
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
        let mut st = self
            .db
            .prepare("SELECT file FROM pending WHERE kind=?1 ORDER BY rowid")?;
        Ok(st
            .query_map([kind], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?)
    }

    pub fn count_pending(&self) -> Result<i64> {
        Ok(self
            .db
            .query_row("SELECT COUNT(*) FROM pending", [], |r| r.get(0))?)
    }

    // ---------- conflicts ----------

    pub fn add_conflict(&self, file: &str, other: &str, orig_path: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO conflicts(file,other,orig_path) VALUES(?1,?2,?3)
             ON CONFLICT(file) DO UPDATE SET other=?2,orig_path=?3",
            params![file, other, orig_path],
        )?;
        Ok(())
    }

    pub fn conflicts(&self) -> Result<Vec<ConflictRow>> {
        let mut st = self
            .db
            .prepare("SELECT file,other,orig_path FROM conflicts ORDER BY rowid")?;
        Ok(st
            .query_map([], |r| {
                Ok(ConflictRow {
                    file: r.get(0)?,
                    other: r.get(1)?,
                    orig_path: r.get(2)?,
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

    pub fn add_old_copy(&self, p: &str) -> Result<()> {
        self.db
            .execute("INSERT OR IGNORE INTO old_copies(path) VALUES(?1)", [p])?;
        Ok(())
    }

    pub fn del_old_copy(&self, p: &str) -> Result<()> {
        self.db
            .execute("DELETE FROM old_copies WHERE path=?1", [p])?;
        Ok(())
    }

    pub fn has_old_copy(&self, p: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM old_copies WHERE path=?1", [p], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn old_copies(&self) -> Result<Vec<String>> {
        let mut st = self
            .db
            .prepare("SELECT path FROM old_copies ORDER BY path")?;
        Ok(st
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    // ---------- dirs ----------

    pub fn add_dir(&self, p: &str) -> Result<()> {
        self.db
            .execute("INSERT OR IGNORE INTO dirs(path) VALUES(?1)", [p])?;
        Ok(())
    }

    pub fn has_dir(&self, p: &str) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT 1 FROM dirs WHERE path=?1", [p], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn del_dir(&self, p: &str) -> Result<()> {
        self.db.execute("DELETE FROM dirs WHERE path=?1", [p])?;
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
            ftype: "note".into(),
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
        s.add_pending("index_put", "f1").unwrap();
        assert_eq!(s.pending("index_put").unwrap(), ["f1"]);
    }

    #[test]
    fn newer_schema_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("s.db");
        Store::open(&p)
            .unwrap()
            .meta_set("schema_version", "99")
            .unwrap();
        let e = Store::open(&p).err().unwrap().to_string();
        assert!(e.contains("schema version 99"), "{e}");
    }
}
