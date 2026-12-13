use std::path::Path;

use crate::keys;
use anyhow::{Context, Result, bail};
use obsink_protocol::ids::FileType;
use diesel::connection::{AnsiTransactionManager, SimpleConnection, TransactionManager};
use diesel::dsl::count_star;
use diesel::prelude::*;
use diesel::sqlite::SqliteConnection;
use diesel_migrations::{EmbeddedMigrations, MigrationHarness, embed_migrations};
use std::cell::{RefCell, RefMut};

mod schema;
use schema::{conflicts, dirs, docs, files, meta, old_copies, pending};

const MIGRATIONS: EmbeddedMigrations = embed_migrations!("migrations");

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

#[derive(Debug, Clone, PartialEq, Eq, Queryable)]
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

#[derive(Queryable)]
struct FileRecord {
    file: String,
    path: String,
    path_key: String,
    ftype: String,
    blob: Option<String>,
    deleted: bool,
    rev: i64,
    last_hash: Option<String>,
    mtime_ms: i64,
    size: i64,
    synced_blob: Option<String>,
    blob_pending: bool,
}

#[derive(Queryable)]
struct DocRecord {
    state: Vec<u8>,
    seq: Option<i64>,
    acked: Vec<u8>,
    snap_upto: i64,
    dirty: bool,
}

/// A file row with a file type that this version does not know.
#[derive(Debug, PartialEq, Queryable)]
pub struct UnknownFile {
    pub file: String,
    pub ftype: String,
}

pub struct Store {
    db: RefCell<SqliteConnection>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut db = path
            .to_str()
            .context("path is not UTF-8")
            .and_then(|url| Ok(SqliteConnection::establish(url)?))
            .with_context(|| format!("cannot open state database {}", path.display()))?;
        db.batch_execute(&format!(
            "PRAGMA busy_timeout = {}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
            BUSY_TIMEOUT.as_millis()
        ))?;
        // The write lock stops a second process from running the same migration.
        db.immediate_transaction::<_, Box<dyn std::error::Error + Send + Sync>, _>(
            |transaction| {
                transaction.run_pending_migrations(MIGRATIONS)?;
                Ok(())
            },
        )
        .map_err(|error| anyhow::anyhow!("cannot set up state database: {error}"))?;
        let store = Store { db: RefCell::new(db) };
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
        Ok(store)
    }

    fn db(&self) -> RefMut<'_, SqliteConnection> {
        self.db.borrow_mut()
    }

    pub fn atomic<T>(&self, work: impl FnOnce() -> Result<T>) -> Result<T> {
        AnsiTransactionManager::begin_transaction_sql(&mut *self.db(), "BEGIN IMMEDIATE")?;
        match work() {
            Ok(out) => {
                AnsiTransactionManager::commit_transaction(&mut *self.db())?;
                Ok(out)
            }
            Err(error) => {
                let _ = AnsiTransactionManager::rollback_transaction(&mut *self.db());
                Err(error)
            }
        }
    }

    pub fn meta_get(&self, meta_key: &str) -> Result<Option<String>> {
        Ok(meta::table
            .filter(meta::key.eq(meta_key))
            .select(meta::value)
            .first(&mut *self.db())
            .optional()?)
    }

    pub fn meta_set(&self, meta_key: &str, value: &str) -> Result<()> {
        diesel::insert_into(meta::table)
            .values((meta::key.eq(meta_key), meta::value.eq(value)))
            .on_conflict(meta::key)
            .do_update()
            .set(meta::value.eq(value))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn meta_int(&self, meta_key: &str) -> Result<i64> {
        Ok(self.meta_get(meta_key)?.and_then(|value| value.parse().ok()).unwrap_or(0))
    }

    // ---------- files ----------

    /// Returns None for a row with an unknown file type.
    fn row(record: FileRecord) -> Option<FileRow> {
        let FileRecord {
            file,
            path,
            path_key,
            ftype,
            blob,
            deleted,
            rev,
            last_hash,
            mtime_ms,
            size,
            synced_blob,
            blob_pending,
        } = record;
        Some(FileRow {
            file,
            path,
            path_key,
            ftype: FileType::parse(&ftype)?,
            blob,
            deleted,
            rev,
            last_hash,
            mtime_ms,
            size,
            synced_blob,
            blob_pending,
        })
    }

    pub fn files(&self) -> Result<Vec<FileRow>> {
        let rows: Vec<FileRecord> = files::table.load(&mut *self.db())?;
        Ok(rows.into_iter().filter_map(Self::row).collect())
    }

    /// The file ID and the type of each row that `files` skips.
    pub fn unknown_files(&self) -> Result<Vec<UnknownFile>> {
        let rows: Vec<UnknownFile> = files::table
            .select((files::file, files::ftype))
            .load(&mut *self.db())?;
        Ok(rows
            .into_iter()
            .filter(|row| FileType::parse(&row.ftype).is_none())
            .collect())
    }

    pub fn reset_file_revs(&self) -> Result<()> {
        diesel::update(files::table)
            .set(files::rev.eq(0))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn put_file(&self, row: &FileRow) -> Result<()> {
        let values = (
            files::path.eq(&row.path),
            files::path_key.eq(&row.path_key),
            files::ftype.eq(row.ftype.as_str()),
            files::blob.eq(&row.blob),
            files::deleted.eq(row.deleted),
            files::rev.eq(row.rev),
            files::last_hash.eq(&row.last_hash),
            files::mtime_ms.eq(row.mtime_ms),
            files::size.eq(row.size),
            files::synced_blob.eq(&row.synced_blob),
            files::blob_pending.eq(row.blob_pending),
        );
        diesel::insert_into(files::table)
            .values((files::file.eq(&row.file), values))
            .on_conflict(files::file)
            .do_update()
            .set(values)
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn delete_file(&self, file: &str) -> Result<()> {
        let db = &mut *self.db();
        diesel::delete(files::table.filter(files::file.eq(file))).execute(db)?;
        diesel::delete(docs::table.filter(docs::doc.eq(file))).execute(db)?;
        diesel::delete(pending::table.filter(pending::file.eq(file))).execute(db)?;
        diesel::delete(meta::table.filter(meta::key.eq(keys::base_key(file)))).execute(db)?;
        Ok(())
    }

    // ---------- docs ----------

    pub fn del_doc(&self, doc: &str) -> Result<()> {
        let db = &mut *self.db();
        diesel::delete(docs::table.filter(docs::doc.eq(doc))).execute(db)?;
        diesel::delete(meta::table.filter(meta::key.eq(keys::base_key(doc)))).execute(db)?;
        Ok(())
    }

    pub fn doc(&self, doc: &str) -> Result<Option<DocRow>> {
        let record: Option<DocRecord> = docs::table
            .filter(docs::doc.eq(doc))
            .select((docs::state, docs::seq, docs::acked, docs::snap_upto, docs::dirty))
            .first(&mut *self.db())
            .optional()?;
        Ok(record.map(|record| DocRow {
            state: record.state,
            seq: record.seq.unwrap_or(0),
            has_cursor: record.seq.is_some(),
            acked: record.acked,
            snap_upto: record.snap_upto,
            dirty: record.dirty,
        }))
    }

    pub fn put_doc(&self, doc: &str, row: &DocRow) -> Result<()> {
        let seq: Option<i64> = row.has_cursor.then_some(row.seq);
        let values = (
            docs::state.eq(&row.state),
            docs::seq.eq(seq),
            docs::acked.eq(&row.acked),
            docs::snap_upto.eq(row.snap_upto),
            docs::dirty.eq(row.dirty),
        );
        diesel::insert_into(docs::table)
            .values((docs::doc.eq(doc), values))
            .on_conflict(docs::doc)
            .do_update()
            .set(values)
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn count_dirty_docs(&self) -> Result<i64> {
        Ok(docs::table
            .filter(docs::dirty.eq(true))
            .select(count_star())
            .first(&mut *self.db())?)
    }

    pub fn dirty_docs(&self) -> Result<Vec<String>> {
        Ok(docs::table
            .filter(docs::dirty.eq(true))
            .select(docs::doc)
            .load(&mut *self.db())?)
    }

    // ---------- pending ----------

    pub fn add_pending(&self, kind: &str, file: &str) -> Result<()> {
        diesel::insert_or_ignore_into(pending::table)
            .values((pending::kind.eq(kind), pending::file.eq(file)))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn del_pending(&self, kind: &str, file: &str) -> Result<()> {
        diesel::delete(pending::table.filter(pending::kind.eq(kind).and(pending::file.eq(file))))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn pending(&self, kind: &str) -> Result<Vec<String>> {
        Ok(pending::table
            .filter(pending::kind.eq(kind))
            .order(pending::rowid)
            .select(pending::file)
            .load(&mut *self.db())?)
    }

    pub fn count_pending(&self) -> Result<i64> {
        Ok(pending::table.select(count_star()).first(&mut *self.db())?)
    }

    // ---------- conflicts ----------

    pub fn add_conflict(&self, file: &str, other_file_id: &str, orig_path: &str) -> Result<()> {
        // An upsert keeps the rowid, so the order of `conflicts` does not change.
        diesel::insert_into(conflicts::table)
            .values((
                conflicts::file.eq(file),
                conflicts::other.eq(other_file_id),
                conflicts::orig_path.eq(orig_path),
            ))
            .on_conflict(conflicts::file)
            .do_update()
            .set((
                conflicts::other.eq(other_file_id),
                conflicts::orig_path.eq(orig_path),
            ))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn conflicts(&self) -> Result<Vec<ConflictRow>> {
        Ok(conflicts::table
            .order(conflicts::rowid)
            .select((conflicts::file, conflicts::other, conflicts::orig_path))
            .load(&mut *self.db())?)
    }

    /// Deletes the conflicts in which `file` is either side.
    pub fn del_conflicts_of(&self, file: &str) -> Result<()> {
        diesel::delete(conflicts::table.filter(conflicts::file.eq(file).or(conflicts::other.eq(file))))
            .execute(&mut *self.db())?;
        Ok(())
    }

    // ---------- old copies ----------

    pub fn add_old_copy(&self, path: &str) -> Result<()> {
        diesel::insert_or_ignore_into(old_copies::table)
            .values(old_copies::path.eq(path))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn del_old_copy(&self, path: &str) -> Result<()> {
        diesel::delete(old_copies::table.filter(old_copies::path.eq(path))).execute(&mut *self.db())?;
        Ok(())
    }

    pub fn has_old_copy(&self, path: &str) -> Result<bool> {
        let found: Option<String> = old_copies::table
            .filter(old_copies::path.eq(path))
            .select(old_copies::path)
            .first(&mut *self.db())
            .optional()?;
        Ok(found.is_some())
    }

    pub fn old_copies(&self) -> Result<Vec<String>> {
        Ok(old_copies::table
            .order(old_copies::path)
            .select(old_copies::path)
            .load(&mut *self.db())?)
    }

    // ---------- dirs ----------

    pub fn add_dir(&self, path: &str) -> Result<()> {
        diesel::insert_or_ignore_into(dirs::table)
            .values(dirs::path.eq(path))
            .execute(&mut *self.db())?;
        Ok(())
    }

    pub fn has_dir(&self, path: &str) -> Result<bool> {
        let found: Option<String> = dirs::table
            .filter(dirs::path.eq(path))
            .select(dirs::path)
            .first(&mut *self.db())
            .optional()?;
        Ok(found.is_some())
    }

    pub fn del_dir(&self, path: &str) -> Result<()> {
        diesel::delete(dirs::table.filter(dirs::path.eq(path))).execute(&mut *self.db())?;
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
        s.db()
            .batch_execute("UPDATE files SET ftype='folder' WHERE file='f2'")
            .unwrap();
        assert_eq!(s.files().unwrap(), vec![canvas]);
        assert_eq!(s.unknown_files().unwrap(), [UnknownFile { file: "f2".into(), ftype: "folder".into() }]);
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

    #[test]
    fn put_doc_clears_the_cursor() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(&d.path().join("s.db")).unwrap();
        let mut doc = DocRow { seq: 4, has_cursor: true, ..DocRow::default() };
        s.put_doc("f1", &doc).unwrap();
        doc.has_cursor = false;
        s.put_doc("f1", &doc).unwrap();
        assert!(!s.doc("f1").unwrap().unwrap().has_cursor);
    }

    #[test]
    fn opens_a_database_made_by_rusqlite() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("state.db");
        std::fs::write(&p, include_bytes!("../tests/fixtures/rusqlite.db")).unwrap();
        let s = Store::open(&p).unwrap();
        assert_eq!(s.meta_int("index_rev").unwrap(), 7);
        assert_eq!(s.files().unwrap(), [row("f1")]);
        let doc = s.doc("f1").unwrap().unwrap();
        assert!(doc.dirty && doc.has_cursor && doc.seq == 4 && doc.acked == [2]);
        assert_eq!(s.pending("index_put").unwrap(), ["f2", "f1"]);
        assert_eq!(s.conflicts().unwrap()[0].orig_path, "a.md");
        assert_eq!(s.old_copies().unwrap(), ["old.md"]);
        assert!(s.has_dir("sub").unwrap());
    }
}
