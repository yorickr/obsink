//! Two files on one path, and the conflicts that the user resolves.

use super::*;

pub(super) enum Same {
    Equal,
    Different,
    Undecided,
}

impl Engine {
    /// Decides whether a colliding file adopts the other id. None means the decision waits.
    pub(super) async fn collision_adopts(&mut self, cur: &Rec, other_file_id: &str) -> Result<Option<bool>> {
        let adopt = match cur.ftype {
            FileType::Data | FileType::Config => true,
            FileType::Blob => cur.rev == 0,
            FileType::Note | FileType::Canvas => match self.same_content(cur, other_file_id).await? {
                Same::Equal => true,
                Same::Different => false,
                Same::Undecided => {
                    let since = *self
                        .collision_since
                        .entry(cur.file.clone())
                        .or_insert_with(Instant::now);
                    if since.elapsed() < COLLISION_WAIT {
                        self.collision_hold.insert(other_file_id.to_string());
                        return Ok(None);
                    }
                    false
                }
            },
        };
        Ok(Some(adopt))
    }

    pub(super) async fn keep_both(&mut self, cur: &Rec, other_file_id: &str) -> Result<()> {
        let new_path = self.unique_path(&cur.path);
        info_msg(format_args!("path conflict: keeping both files"));
        debug_msg(format_args!("conflict rename {} to {new_path}", cur.path));
        self.audit(
            AuditKind::Conflict,
            Fields {
                path: Some(new_path.clone()),
                doc: Some(cur.file.clone()),
                other: Some(other_file_id.to_string()),
                message: Some(format!(
                    "same path as another file, renamed from {}",
                    cur.path
                )),
                ..Fields::default()
            },
        );
        self.move_rec(&cur.file, &new_path).await?;
        if cur.ftype != FileType::Blob {
            self.store.add_conflict(&cur.file, other_file_id, &cur.path)?;
        }
        if self.files.get(other_file_id).is_some_and(|file_record| !file_record.deleted) {
            if self.files[other_file_id].ftype.is_doc() {
                self.pull_one(other_file_id).await?;
                self.sched_reconcile(other_file_id, Duration::ZERO);
            } else {
                self.on_remote_blob(other_file_id).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn lose_collision(&mut self, id: &str, other_file_id: &str) -> Result<()> {
        let Some(cur) = self.files.get(id).cloned() else {
            return Ok(());
        };
        let Some(adopt) = self.collision_adopts(&cur, other_file_id).await? else {
            return Ok(());
        };
        self.collision_since.remove(id);
        self.collision_hold.remove(other_file_id);
        if adopt {
            return self.adopt(id, other_file_id).await;
        }
        self.keep_both(&cur, other_file_id).await
    }

    /// Compares the local file `cur` with the live file `other`.
    pub(super) async fn same_content(&mut self, cur: &Rec, other_file_id: &str) -> Result<Same> {
        self.learn_file(other_file_id).await?;
        let Some(out) = self.files.get(other_file_id).cloned() else {
            return Ok(Same::Different);
        };
        if out.deleted || out.ftype != cur.ftype {
            return Ok(Same::Different);
        }
        let Some(disk) = self
            .root
            .read(&cur.path)
            .ok()
            .and_then(|file_bytes| String::from_utf8(file_bytes).ok())
        else {
            return Ok(Same::Different);
        };
        let format = out.format.unwrap_or(Format::Text);
        self.pull_one(other_file_id).await?;
        let rendered = render_file(&self.docs[other_file_id].doc, format, None);
        if self.docs[other_file_id].seq == 0 && rendered.trim().is_empty() && !disk.trim().is_empty() {
            return Ok(Same::Undecided);
        }
        Ok(if content_equal(format, &rendered, &disk) {
            Same::Equal
        } else {
            Same::Different
        })
    }

    /// Makes the index entry of `id` known, from the server if needed.
    pub(super) async fn learn_file(&mut self, id: &str) -> Result<()> {
        if self.files.contains_key(id) {
            return Ok(());
        }
        if let Some(connection) = self.conn.clone() {
            let (rev, entries) = connection.index_pull(self.index_rev.saturating_sub(1)).await?;
            for entry in &entries {
                let _ = Box::pin(self.apply_entry(entry)).await;
            }
            self.set_index_rev(rev)?;
        }
        Ok(())
    }

    /// Puts the keys of the file on disk into the shared document. The next reconcile writes the result to disk.
    pub(super) fn merge_into_disk(&mut self, other_record: &Rec) -> Result<()> {
        let Some(format) = other_record.format else {
            return Ok(());
        };
        let Some(disk) = self
            .root
            .read(&other_record.path)
            .ok()
            .and_then(|file_bytes| String::from_utf8(file_bytes).ok())
        else {
            return Ok(());
        };
        let remote = render_file(&self.docs[&other_record.file].doc, format, Some(&disk));
        let merged = if other_record.path == shared_plugins_path(&self.rules.config_dir) {
            merge_id_lists(&remote, &disk)
        } else {
            merge_data(format, &remote, &disk)
        };
        let Some(merged) = merged else {
            return Ok(());
        };
        let id = &other_record.file;
        if !content_equal(format, &merged, &remote) {
            if self.apply_disk_edit(id, other_record, format, &merged).is_none() {
                return Ok(());
            }
            self.mark_dirty(id);
            self.persist_doc(id)?;
        }
        if let Some(stored) = self.files.get_mut(id) {
            stored.last_hash = Some(sha256_hex(disk.as_bytes()));
        }
        self.persist_rec(id)
    }

    pub(super) async fn adopt(&mut self, mine: &str, other_file_id: &str) -> Result<()> {
        let Some(mine_rec) = self.files.get(mine).cloned() else {
            return Ok(());
        };
        if mine_rec.rev > 0 {
            self.tombstone(mine).await?;
        } else {
            self.files.remove(mine);
            self.pending_idx.remove(mine);
            if self.by_key.get(&mine_rec.path_key) == Some(&mine_rec.file) {
                self.by_key.remove(&mine_rec.path_key);
            }
            self.store.delete_file(mine)?;
        }
        self.docs.remove(mine);
        self.blobs.inflight.remove(mine);
        self.learn_file(other_file_id).await?;
        let Some(out) = self.files.get(other_file_id).cloned() else {
            return Ok(());
        };
        if out.deleted {
            return Ok(());
        }
        if out.ftype.is_doc() {
            self.pull_one(other_file_id).await?;
            if matches!(mine_rec.ftype, FileType::Data | FileType::Config) {
                self.merge_into_disk(&out)?;
            }
            self.reconcile(other_file_id).await?;
        } else {
            self.on_remote_blob(other_file_id).await?;
        }
        Ok(())
    }

    pub(super) async fn resolve_conflict(&mut self, path: &str, resolve: Resolve) -> Result<()> {
        let n = normalize_path(path).map_err(|_| anyhow!(INVALID_PATH))?;
        let path_key = fold_path(&n);
        let row = self
            .store
            .conflicts()?
            .into_iter()
            .find(|client| {
                fold_path(&client.orig_path) == path_key
                    || self
                        .files
                        .get(&client.file)
                        .is_some_and(|file_record| !file_record.deleted && fold_path(&file_record.path) == path_key)
            })
            .ok_or_else(|| anyhow!("no pending conflict for this path"))?;
        let mine = self
            .files
            .get(&row.file)
            .filter(|file_record| !file_record.deleted)
            .cloned()
            .ok_or_else(|| anyhow!("the conflict copy no longer exists"))?;
        match resolve {
            Resolve::KeepBoth => {}
            Resolve::KeepTheirs => {
                self.remove_local(&mine)?;
                self.local_deleted(&row.file).await?;
            }
            Resolve::KeepMine => {
                if let Some(theirs) = self.files.get(&row.other).filter(|file_record| !file_record.deleted).cloned() {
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
}
