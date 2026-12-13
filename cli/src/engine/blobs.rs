//! Attachments: upload, download, local changes and old versions.

use super::*;

/// The transfers that run, and the downloads that wait for a retry.
pub(super) struct Blobs {
    pub(super) inflight: HashSet<String>,
    pub(super) sender: mpsc::UnboundedSender<BlobDone>,
    pub(super) receiver: Option<mpsc::UnboundedReceiver<BlobDone>>,
    budget: Arc<Semaphore>,
    slots: Arc<Semaphore>,
    fails: HashMap<String, DlFail>,
}

impl Blobs {
    pub(super) fn new(max_parallel: usize) -> Blobs {
        let (sender, receiver) = mpsc::unbounded_channel();
        Blobs {
            inflight: HashSet::new(),
            sender,
            receiver: Some(receiver),
            budget: Arc::new(Semaphore::new(BLOB_BUDGET_KB)),
            slots: Arc::new(Semaphore::new(max_parallel.max(1))),
            fails: HashMap::new(),
        }
    }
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

pub(super) struct DlFail {
    blob: String,
    n: usize,
    next: Instant,
}

pub(super) async fn fetch_blob(
    api: &crate::transport::Api,
    codec: &Codec,
    blob: &str,
    file: &str,
    budget: &Arc<Semaphore>,
) -> Result<(String, Vec<u8>)> {
    let data = api.get_blob_budgeted(blob, budget, BLOB_BUDGET_KB).await?;
    if sha256_hex(&data.0) != blob {
        bail!("blob hash mismatch");
    }
    let plain = codec
        .open_vec(Kind::Blob, file, data.0)
        .map_err(|error| anyhow!("{error}"))?;
    drop(data.1);
    Ok((sha256_hex(&plain), plain))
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
pub async fn blob_versions(connection: &Conn, codec: &Codec, file: &str) -> Result<Vec<BlobVer>> {
    match connection
        .request(|rid| ClientMsg::BlobVersions {
            id: rid,
            file: file.to_string(),
        })
        .await?
    {
        ServerMsg::BlobVersions { list, .. } => Ok(list
            .into_iter()
            .map(|value| {
                let device = b64d(&value.meta)
                    .ok()
                    .and_then(|raw| codec.open(Kind::Meta, file, &raw).ok())
                    .and_then(|path| serde_json::from_slice::<serde_json::Value>(&path).ok())
                    .and_then(|parsed| parsed.get("dev").and_then(|dir| dir.as_str()).map(str::to_string));
                BlobVer {
                    rev: value.rev,
                    blob: value.blob,
                    created: value.created,
                    device,
                    size: value.size,
                }
            })
            .collect()),
        ServerMsg::Error { message, .. } => bail!("{message}"),
        other => Err(unexpected_reply(&other)),
    }
}

impl Engine {
    pub(super) async fn upload_blob_now(&mut self, id: &str) -> Result<()> {
        if self.conn.is_none() {
            self.store.add_pending(keys::PENDING_BLOB_UP, id)?;
            if let Some(file_record) = self.files.get_mut(id) {
                file_record.blob_pending = true;
            }
            self.persist_rec(id)?;
            return Ok(());
        }
        self.spawn_upload(id);
        Ok(())
    }

    pub(super) fn spawn_upload(&mut self, id: &str) {
        if !self.blobs.inflight.insert(format!("up:{id}")) {
            return;
        }
        self.blobs.inflight.insert(id.to_string());
        let Some(file_record) = self.files.get(id) else {
            return;
        };
        let Ok(abs) = self.root.resolve(&file_record.path) else {
            return;
        };
        let codec = self.cfg.codec.clone();
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let sender = self.blobs.sender.clone();
        let (slots, budget) = (self.blobs.slots.clone(), self.blobs.budget.clone());
        let file = id.to_string();
        let root_stat = self.root.stat(&file_record.path).ok().flatten();
        tokio::spawn(async move {
            let _slot = slots.acquire_owned().await;
            let size_kb = std::fs::metadata(&abs)
                .map_or(1, |meta| (meta.len() as usize / 1024 + 1).min(BLOB_BUDGET_KB));
            let _mem = budget.acquire_many_owned(size_kb as u32).await;
            let joined = tokio::task::spawn_blocking({
                let file = file.clone();
                let abs = abs.clone();
                move || codec.seal_file(Kind::Blob, &file, &abs)
            })
            .await;
            let message = match joined {
                Ok(Ok((sealed, plain))) => {
                    let blob = sha256_hex(&sealed);
                    match api.put_blob(&blob, bytes::Bytes::from(sealed)).await {
                        Ok(()) => BlobDone::Uploaded {
                            file,
                            blob,
                            plain,
                            stat: root_stat,
                        },
                        Err(upload_error) => BlobDone::UploadFailed {
                            file,
                            err: format!("{upload_error:#}"),
                        },
                    }
                }
                Ok(Err(upload_error)) => BlobDone::UploadFailed {
                    file,
                    err: upload_error.to_string(),
                },
                Err(upload_error) => BlobDone::UploadFailed {
                    file,
                    err: upload_error.to_string(),
                },
            };
            let _ = sender.send(message);
        });
    }

    pub(super) async fn flush_blob_uploads(&mut self) -> Result<()> {
        for id in self.store.pending(keys::PENDING_BLOB_UP)? {
            match self.files.get(&id) {
                Some(file_record) if !file_record.deleted && !self.root.is_gone(&file_record.path) => {
                    self.spawn_upload(&id)
                }
                _ => self.store.del_pending(keys::PENDING_BLOB_UP, &id)?,
            }
        }
        Ok(())
    }

    pub(super) async fn retry_blob_downloads(&mut self) {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|file_record| {
                !file_record.deleted && !file_record.ftype.is_doc() && file_record.blob.is_some() && file_record.synced_blob != file_record.blob
            })
            .map(|file_record| file_record.file.clone())
            .collect();
        for id in ids {
            if let Err(error) = self.on_remote_blob(&id).await {
                warn_err(&error);
            }
        }
    }

    pub(super) async fn on_blob_done(&mut self, done: BlobDone) -> Result<()> {
        match done {
            BlobDone::Uploaded {
                file,
                blob,
                plain,
                stat: file_stat,
            } => self.on_uploaded(file, blob, plain, file_stat).await,
            BlobDone::UploadFailed { file, err: error } => {
                self.blobs.inflight.remove(&format!("up:{file}"));
                self.blobs.inflight.remove(&file);
                tracing::warn!("blob upload deferred: {error}");
                self.store.add_pending(keys::PENDING_BLOB_UP, &file)?;
                self.retry_at = Instant::now() + PENDING_RETRY;
                Ok(())
            }
            BlobDone::Downloaded {
                file,
                blob,
                plain,
                tmp,
                expect_local,
            } => self.on_downloaded(file, blob, plain, tmp, expect_local),
            BlobDone::DownloadFailed { file, err: error } => {
                self.on_download_failed(file, &error);
                Ok(())
            }
        }
    }

    pub(super) async fn on_uploaded(
        &mut self,
        file: String,
        blob: String,
        plain: String,
        stat: Option<Stat>,
    ) -> Result<()> {
        self.blobs.inflight.remove(&format!("up:{file}"));
        self.blobs.inflight.remove(&file);
        self.store.del_pending(keys::PENDING_BLOB_UP, &file)?;
        let Some(file_record) = self.files.get_mut(&file) else {
            return Ok(());
        };
        file_record.blob = Some(blob.clone());
        file_record.blob_pending = false;
        file_record.last_hash = Some(plain);
        file_record.synced_blob = Some(blob);
        if let Some(found) = stat {
            file_record.mtime_ms = found.mtime_ms;
            file_record.size = found.size;
        }
        self.put_index(&file).await
    }

    pub(super) fn on_downloaded(
        &mut self,
        file: String,
        blob: String,
        plain: String,
        tmp: PathBuf,
        expect_local: Option<String>,
    ) -> Result<()> {
        self.blobs.inflight.remove(&format!("down:{file}"));
        self.blobs.inflight.remove(&file);
        self.blobs.fails.remove(&file);
        let Some(file_record) = self.files.get(&file).cloned() else {
            let _ = std::fs::remove_file(&tmp);
            return Ok(());
        };
        if file_record.deleted || file_record.blob.as_deref() != Some(blob.as_str()) {
            let _ = std::fs::remove_file(&tmp);
            return Ok(());
        }
        let now_local = self
            .root
            .resolve(&file_record.path)
            .ok()
            .and_then(|abs| sha256_file(&abs).ok());
        if now_local != expect_local {
            let _ = std::fs::remove_file(&tmp);
            tracing::info!("file changed while downloading, keeping the local file");
            self.sched_reconcile(&file, UNSETTLED_RECONCILE);
            return Ok(());
        }
        self.tag(&file_record.path, &plain);
        let created = self.root.install_file(&file_record.path, &tmp)?;
        for dir in created {
            self.store.add_dir(&dir)?;
        }
        let file_stat = self.root.stat(&file_record.path)?;
        let stored = self.files.get_mut(&file).unwrap();
        stored.last_hash = Some(plain);
        stored.synced_blob = Some(blob);
        if let Some(found) = file_stat {
            stored.mtime_ms = found.mtime_ms;
            stored.size = found.size;
        }
        self.persist_rec(&file)
    }

    pub(super) fn on_download_failed(&mut self, file: String, error: &str) {
        self.blobs.inflight.remove(&format!("down:{file}"));
        self.blobs.inflight.remove(&file);
        let Some(blob) = self.files.get(&file).and_then(|file_record| file_record.blob.clone()) else {
            self.blobs.fails.remove(&file);
            return;
        };
        let fails = match self.blobs.fails.get(&file) {
            Some(prev) if prev.blob == blob => prev.n,
            _ => 0,
        };
        if fails == 0 {
            warn_msg(format_args!("blob download failed, retrying: {error}"));
        } else {
            debug_msg(format_args!("blob download failed again: {error}"));
        }
        let delay = BLOB_RETRY[fails.min(BLOB_RETRY.len() - 1)];
        self.blobs.fails.insert(
            file,
            DlFail {
                blob,
                n: fails + 1,
                next: Instant::now() + delay,
            },
        );
    }

    pub(super) fn spawn_download(&mut self, id: &str, expect_local: Option<String>) -> Result<()> {
        if self.blobs.inflight.contains(&format!("down:{id}")) {
            return Ok(());
        }
        let Some(file_record) = self.files.get(id) else {
            return Ok(());
        };
        let Some(blob) = file_record.blob.clone() else {
            return Ok(());
        };
        let tmp = self.root.tmp_in(&file_record.path)?;
        self.blobs.inflight.insert(format!("down:{id}"));
        self.blobs.inflight.insert(id.to_string());
        let codec = self.cfg.codec.clone();
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let sender = self.blobs.sender.clone();
        let (slots, budget) = (self.blobs.slots.clone(), self.blobs.budget.clone());
        let file = id.to_string();
        tokio::spawn(async move {
            let _slot = slots.acquire_owned().await;
            let fetched = fetch_blob(&api, &codec, &blob, &file, &budget).await;
            let message = match fetched {
                Ok((plain_hash, plain)) => match crate::fs::write_synced(&tmp, &plain) {
                    Ok(()) => BlobDone::Downloaded {
                        file,
                        blob,
                        plain: plain_hash,
                        tmp,
                        expect_local,
                    },
                    Err(download_error) => {
                        let _ = std::fs::remove_file(&tmp);
                        BlobDone::DownloadFailed {
                            file,
                            err: download_error.to_string(),
                        }
                    }
                },
                Err(download_error) => {
                    let _ = std::fs::remove_file(&tmp);
                    BlobDone::DownloadFailed {
                        file,
                        err: format!("{download_error:#}"),
                    }
                }
            };
            let _ = sender.send(message);
        });
        Ok(())
    }

    pub(super) async fn on_remote_blob(&mut self, id: &str) -> Result<()> {
        let Some(file_record) = self.files.get(id).cloned() else {
            return Ok(());
        };
        if file_record.deleted
            || !self.synced(&file_record.path)
            || file_record.synced_blob.is_some() && file_record.synced_blob == file_record.blob
        {
            return Ok(());
        }
        let abs = self.root.resolve(&file_record.path)?;
        let exists = self.root.stat(&file_record.path)?.is_some();
        if !exists {
            return self.spawn_download(id, None);
        }
        let local = sha256_file(&abs)?;
        if file_record.last_hash.is_none() || file_record.synced_blob.is_none() {
            return Box::pin(self.reconcile_blob(id)).await;
        }
        if file_record.last_hash.as_deref() != Some(local.as_str()) {
            let alt = self.unique_path(&file_record.path);
            tracing::info!("file changed on both sides, keeping both");
            self.audit(
                AuditKind::Conflict,
                Fields {
                    path: Some(alt.clone()),
                    doc: Some(file_record.file.clone()),
                    message: Some(format!(
                        "attachment changed on both sides, renamed from {}",
                        file_record.path
                    )),
                    ..Fields::default()
                },
            );
            self.keep_copy(&file_record, &alt).await?;
            return self.spawn_download(id, None);
        }
        self.spawn_download(id, Some(local))
    }

    /// Moves the local file of `rec` to `alt`, syncs it as a new file and registers the conflict.
    pub(super) async fn keep_copy(&mut self, file_record: &Rec, alt: &str) -> Result<()> {
        self.root.rename(&file_record.path, alt)?;
        if let Some(stored) = self.files.get_mut(&file_record.file) {
            stored.last_hash = None;
            stored.synced_blob = None;
        }
        self.persist_rec(&file_record.file)?;
        let Some(file_stat) = self.root.stat(alt)? else {
            return Ok(());
        };
        let Some(classified) = classify_sized(alt, file_stat.size, &self.rules) else {
            return Ok(());
        };
        self.create_local(alt, classified, file_stat).await?;
        if let Some(copy) = self.id_by_path(alt) {
            self.store.add_conflict(&copy, &file_record.file, &file_record.path)?;
        }
        Ok(())
    }

    pub(super) async fn reconcile_blob(&mut self, id: &str) -> Result<()> {
        let Some(file_record) = self.files.get(id).cloned() else {
            return Ok(());
        };
        let file_stat = self.root.stat(&file_record.path)?;
        let Some(found) = file_stat else {
            if file_record.synced_blob.is_some() && file_record.last_hash.is_some() {
                self.local_deleted(id).await?;
            } else if file_record.blob.is_some() {
                self.spawn_download(id, None)?;
            }
            return Ok(());
        };
        if file_record.synced_blob.is_some() && file_record.mtime_ms == found.mtime_ms && file_record.size == found.size {
            return Ok(());
        }
        let abs = self.root.resolve(&file_record.path)?;
        let plain = sha256_file(&abs)?;
        if file_record.synced_blob.is_some() && file_record.last_hash.as_deref() == Some(plain.as_str()) {
            let stored = self.files.get_mut(id).unwrap();
            stored.mtime_ms = found.mtime_ms;
            stored.size = found.size;
            return self.persist_rec(id);
        }
        if file_record.synced_blob.is_some()
            && let Some(classified) = self.conversion(&file_record)
        {
            return Box::pin(self.convert(id, classified)).await;
        }
        if file_record.synced_blob.is_none() && file_record.blob.is_some() {
            return self.meet_remote_blob(&file_record, plain, found).await;
        }
        self.upload_blob_now(id).await
    }

    /// A local file at the path of a blob that this device never had: the same content is adopted, other content moves aside.
    pub(super) async fn meet_remote_blob(&mut self, file_record: &Rec, plain: String, found: Stat) -> Result<()> {
        let id = &file_record.file;
        match self.remote_blob_plain_matches(file_record, &plain).await {
            Some(true) => {
                let stored = self.files.get_mut(id).unwrap();
                stored.last_hash = Some(plain);
                stored.synced_blob = file_record.blob.clone();
                stored.mtime_ms = found.mtime_ms;
                stored.size = found.size;
                self.persist_rec(id)
            }
            Some(false) => {
                let alt = self.unique_path(&file_record.path);
                tracing::info!("same path on both sides, keeping both");
                self.audit(
                    AuditKind::Conflict,
                    Fields {
                        path: Some(alt.clone()),
                        doc: Some(file_record.file.clone()),
                        message: Some(format!(
                            "attachment differs from the synced file, renamed from {}",
                            file_record.path
                        )),
                        ..Fields::default()
                    },
                );
                self.keep_copy(file_record, &alt).await?;
                self.spawn_download(id, None)
            }
            None => Ok(()),
        }
    }

    pub(super) async fn remote_blob_plain_matches(&self, file_record: &Rec, local_plain: &str) -> Option<bool> {
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let blob = file_record.blob.clone()?;
        let data = api
            .get_blob_budgeted(&blob, &self.blobs.budget, BLOB_BUDGET_KB)
            .await
            .ok()?;
        let plain = self
            .cfg
            .codec
            .open_vec(Kind::Blob, &file_record.file, data.0)
            .ok()?;
        Some(sha256_hex(&plain) == local_plain)
    }

    pub(super) async fn retry_failed_downloads(&mut self, now: Instant) {
        let due: Vec<String> = self
            .blobs.fails
            .iter()
            .filter(|(_, fail)| now >= fail.next)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            let live = self
                .files
                .get(&id)
                .is_some_and(|file_record| !file_record.deleted && file_record.blob.is_some() && file_record.synced_blob != file_record.blob)
                && self.files.get(&id).and_then(|file_record| file_record.blob.as_ref())
                    == self.blobs.fails.get(&id).map(|fail| &fail.blob);
            if !live {
                self.blobs.fails.remove(&id);
                continue;
            }
            if let Some(fail) = self.blobs.fails.get_mut(&id) {
                fail.next = now + DOWNLOAD_HOLD;
            }
            if let Err(error) = self.on_remote_blob(&id).await {
                warn_err(&error);
            }
        }
    }

    pub(super) async fn fetch_blob(&self, file: &str, content_hash: &str) -> Result<Vec<u8>> {
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let data = api.get_blob(content_hash).await?;
        if sha256_hex(&data) != content_hash {
            bail!("blob hash mismatch");
        }
        self.cfg
            .codec
            .open_vec(Kind::Blob, file, data)
            .map_err(|error| anyhow!("{error}"))
    }

    pub(super) fn write_blob_local(&mut self, id: &str, blob: &str, plain: &[u8]) -> Result<()> {
        let path = self.files[id].path.clone();
        let tmp = self.root.tmp_in(&path)?;
        std::fs::write(&tmp, plain)?;
        let content_hash = sha256_hex(plain);
        self.tag(&path, &content_hash);
        let created = self.root.install_file(&path, &tmp)?;
        for dir in created {
            self.store.add_dir(&dir)?;
        }
        let file_stat = self.root.stat(&path)?;
        let file_record = self.files.get_mut(id).unwrap();
        file_record.blob = Some(blob.to_string());
        file_record.synced_blob = Some(blob.to_string());
        file_record.last_hash = Some(content_hash);
        if let Some(found) = file_stat {
            file_record.mtime_ms = found.mtime_ms;
            file_record.size = found.size;
        }
        Ok(())
    }

    pub(super) async fn restore_blob_version(&mut self, path: &str, rev: Option<i64>) -> Result<()> {
        let rev = rev.ok_or_else(|| anyhow!("give the version with --version"))?;
        let file_record = self
            .rec_by_path(path)
            .filter(|candidate| !candidate.deleted && !candidate.ftype.is_doc())
            .cloned()
            .ok_or_else(|| anyhow!("file is not synced"))?;
        let connection = self.conn.clone().ok_or_else(|| anyhow!("offline"))?;
        let versions = blob_versions(&connection, &self.cfg.codec, &file_record.file)
            .await?
            .into_iter()
            .find(|versions| versions.rev == rev)
            .ok_or_else(|| anyhow!("version is gone"))?;
        let plain = self.fetch_blob(&file_record.file, &versions.blob).await?;
        self.write_blob_local(&file_record.file, &versions.blob, &plain)?;
        self.put_index(&file_record.file).await?;
        self.audit(
            AuditKind::Restore,
            Fields {
                path: Some(file_record.path.clone()),
                doc: Some(file_record.file.clone()),
                message: Some(format!("restored version {rev}")),
                ..Fields::default()
            },
        );
        self.flush_audit().await;
        eprintln!("restored version {rev}");
        Ok(())
    }
}
