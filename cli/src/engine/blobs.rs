//! Attachments: upload, download, local changes and old versions.

use super::*;

/// The channel and the limits of the transfers.
pub(super) struct Blobs {
    pub(super) sender: mpsc::UnboundedSender<BlobDone>,
    pub(super) receiver: Option<mpsc::UnboundedReceiver<BlobDone>>,
    budget: Arc<Semaphore>,
    slots: Arc<Semaphore>,
}

impl Blobs {
    pub(super) fn new(max_parallel: usize) -> Blobs {
        let (sender, receiver) = mpsc::unbounded_channel();
        Blobs {
            sender,
            receiver: Some(receiver),
            budget: Arc::new(Semaphore::new(BLOB_BUDGET_KB)),
            slots: Arc::new(Semaphore::new(max_parallel.max(1))),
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
    pub(super) next: Instant,
}

/// Downloads an attachment, checks its hash and decrypts it. Returns the hash of the content and the content.
async fn fetch_attachment(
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
                    .and_then(|parsed| parsed.get("dev").and_then(|device| device.as_str()).map(str::to_string));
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

/// True when another device has a newer blob that is not on disk yet.
fn remote_waits(file_record: &Rec) -> bool {
    file_record.synced_blob.is_some() && file_record.blob.is_some() && file_record.synced_blob != file_record.blob
}

impl Engine {
    pub(super) async fn upload_blob(&mut self, id: &str) -> Result<()> {
        if self.conn.is_none() {
            self.store.add_pending(keys::PENDING_BLOB_UP, id)?;
            if let Some(file_record) = self.files.get_mut(id) {
                file_record.blob_pending = true;
            }
            self.save_rec(id)?;
            return Ok(());
        }
        self.spawn_upload(id);
        Ok(())
    }

    pub(super) fn spawn_upload(&mut self, id: &str) {
        if !self.files.start_upload(id) {
            return;
        }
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
            let size_kb =
                std::fs::metadata(&abs).map_or(1, |meta| (meta.len() as usize / 1024 + 1).min(BLOB_BUDGET_KB));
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
                    if remote_waits(file_record) {
                        self.store.del_pending(keys::PENDING_BLOB_UP, &id)?;
                        self.meet_waiting_blob(&id).await?;
                    } else {
                        self.spawn_upload(&id)
                    }
                }
                _ => self.store.del_pending(keys::PENDING_BLOB_UP, &id)?,
            }
        }
        Ok(())
    }

    pub(super) async fn download_missing_blobs(&mut self) {
        let ids: Vec<String> = self
            .files
            .values()
            .filter(|file_record| {
                !file_record.deleted
                    && !file_record.ftype.is_doc()
                    && file_record.blob.is_some()
                    && file_record.synced_blob != file_record.blob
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
                self.files.end_upload(&file);
                tracing::warn!("blob upload deferred: {error}");
                self.store.add_pending(keys::PENDING_BLOB_UP, &file)?;
                self.send_failed = true;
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
        self.files.end_upload(&file);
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
        self.files.set_downloading(&file, false);
        *self.files.failed_download(&file) = None;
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
            self.schedule_reconcile(&file, UNSETTLED_RECONCILE);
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
        self.save_rec(&file)
    }

    pub(super) fn on_download_failed(&mut self, file: String, error: &str) {
        self.files.set_downloading(&file, false);
        let Some(blob) = self.files.get(&file).and_then(|file_record| file_record.blob.clone()) else {
            *self.files.failed_download(&file) = None;
            return;
        };
        let fails = match self.files.failed_download(&file) {
            Some(prev) if prev.blob == blob => prev.n,
            _ => 0,
        };
        if fails == 0 {
            warn_msg(format_args!("blob download failed, retrying: {error}"));
        } else {
            debug_msg(format_args!("blob download failed again: {error}"));
        }
        let delay = BLOB_RETRY[fails.min(BLOB_RETRY.len() - 1)];
        *self.files.failed_download(&file) = Some(DlFail {
            blob,
            n: fails + 1,
            next: Instant::now() + delay,
        });
    }

    pub(super) fn spawn_download(&mut self, id: &str, expect_local: Option<String>) -> Result<()> {
        if self.files.is_downloading(id) {
            return Ok(());
        }
        let Some(file_record) = self.files.get(id) else {
            return Ok(());
        };
        let Some(blob) = file_record.blob.clone() else {
            return Ok(());
        };
        let tmp = self.root.tmp_in(&file_record.path)?;
        self.files.set_downloading(id, true);
        let codec = self.cfg.codec.clone();
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        let sender = self.blobs.sender.clone();
        let (slots, budget) = (self.blobs.slots.clone(), self.blobs.budget.clone());
        let file = id.to_string();
        tokio::spawn(async move {
            let _slot = slots.acquire_owned().await;
            let fetched = fetch_attachment(&api, &codec, &blob, &file, &budget).await;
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
        if file_record.synced_blob.is_none() {
            return Box::pin(self.reconcile_blob(id)).await;
        }
        if file_record.last_hash.as_deref() != Some(local.as_str()) {
            self.move_to_conflict_copy(&file_record, "attachment changed on both sides", None)
                .await?;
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
        self.save_rec(&file_record.file)?;
        let Some(file_stat) = self.root.stat(alt)? else {
            return Ok(());
        };
        let Some(classified) = classify_sized(alt, file_stat.size, &self.rules) else {
            return Ok(());
        };
        self.kept_after_delete.insert(alt.to_string());
        self.create_local(alt, classified, file_stat).await?;
        self.kept_after_delete.remove(alt);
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
        if file_record.synced_blob.is_some() && file_record.mtime_ms == found.mtime_ms && file_record.size == found.size
        {
            return Ok(());
        }
        let abs = self.root.resolve(&file_record.path)?;
        let plain = sha256_file(&abs)?;
        if file_record.synced_blob.is_some() && file_record.last_hash.as_deref() == Some(plain.as_str()) {
            let stored = self.files.get_mut(id).unwrap();
            stored.mtime_ms = found.mtime_ms;
            stored.size = found.size;
            return self.save_rec(id);
        }
        if file_record.synced_blob.is_some()
            && let Some(classified) = self.conversion(&file_record)
        {
            return Box::pin(self.convert_type(id, classified)).await;
        }
        if file_record.synced_blob.is_none() && file_record.blob.is_some() {
            return self.meet_remote_blob(&file_record, plain, found).await;
        }
        if remote_waits(&file_record) {
            return self.meet_waiting_blob(id).await;
        }
        self.upload_blob(id).await
    }

    /// A local edit while a remote version waits follows the rule for an attachment changed on both sides.
    async fn meet_waiting_blob(&mut self, id: &str) -> Result<()> {
        if self.files.is_downloading(id) {
            return Ok(());
        }
        Box::pin(self.on_remote_blob(id)).await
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
                self.save_rec(id)
            }
            Some(false) => {
                self.move_to_conflict_copy(file_record, "attachment differs from the synced file", None)
                    .await?;
                self.spawn_download(id, None)
            }
            None => Ok(()),
        }
    }

    pub(super) async fn remote_blob_plain_matches(&self, file_record: &Rec, local_plain: &str) -> Option<bool> {
        let blob = file_record.blob.as_deref()?;
        let (content_hash, _) = self.download_attachment(&file_record.file, blob).await.ok()?;
        Some(content_hash == local_plain)
    }

    pub(super) async fn retry_failed_downloads(&mut self, now: Instant) {
        for id in self.files.due_downloads(now) {
            let blob = self
                .files
                .get(&id)
                .filter(|file_record| !file_record.deleted && file_record.synced_blob != file_record.blob)
                .and_then(|file_record| file_record.blob.clone());
            let fail = self.files.failed_download(&id);
            if fail.as_ref().map(|fail| &fail.blob) != blob.as_ref() {
                *fail = None;
                continue;
            }
            if let Some(fail) = fail {
                fail.next = now + DOWNLOAD_HOLD;
            }
            if let Err(error) = self.on_remote_blob(&id).await {
                warn_err(&error);
            }
        }
    }

    pub(super) async fn download_attachment(&self, file: &str, blob: &str) -> Result<(String, Vec<u8>)> {
        let api = crate::transport::Api::new(&self.cfg.base_url, Some(self.cfg.auth.clone()));
        fetch_attachment(&api, &self.cfg.codec, blob, file, &self.blobs.budget).await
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
        let (_, plain) = self.download_attachment(&file_record.file, &versions.blob).await?;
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
