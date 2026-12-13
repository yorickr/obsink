//! The records of the files.

use super::blobs::DlFail;
use super::*;

/// What belongs to a file ID, as long as the file is known.
#[derive(Default)]
struct FileState {
    rec: Option<Rec>,
    /// The server does not have the newest index change.
    pending_index: bool,
    /// A collision is not decided yet, so this file is not reconciled.
    held: bool,
    collision_since: Option<Instant>,
    /// The other file of a collision that is not decided yet.
    collision_other: Option<String>,
    reconcile_at: Option<Instant>,
    /// A delete that waits for the new name of a rename.
    parked: Option<Parked>,
    /// The file does not parse, and the log shows it.
    invalid: bool,
    uploading: bool,
    downloading: bool,
    failed_download: Option<DlFail>,
}

#[derive(Default)]
pub(super) struct Files(HashMap<String, FileState>);

impl std::ops::Index<&str> for Files {
    type Output = Rec;

    fn index(&self, id: &str) -> &Rec {
        self.get(id).expect("file record")
    }
}

impl Files {
    fn entry(&mut self, id: &str) -> &mut FileState {
        self.0.entry(id.to_string()).or_default()
    }

    pub(super) fn get(&self, id: &str) -> Option<&Rec> {
        self.0.get(id)?.rec.as_ref()
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut Rec> {
        self.0.get_mut(id)?.rec.as_mut()
    }

    pub(super) fn contains_key(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    pub(super) fn insert(&mut self, id: String, rec: Rec) {
        self.entry(&id).rec = Some(rec);
    }

    pub(super) fn remove(&mut self, id: &str) {
        self.0.remove(id);
    }

    pub(super) fn values(&self) -> impl Iterator<Item = &Rec> {
        self.0.values().filter_map(|state| state.rec.as_ref())
    }

    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut Rec> {
        self.0.values_mut().filter_map(|state| state.rec.as_mut())
    }

    fn ids(&self, matches: impl Fn(&FileState) -> bool) -> Vec<String> {
        self.0
            .iter()
            .filter(|(_, state)| matches(state))
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) fn set_pending_index(&mut self, id: &str, on: bool) {
        self.entry(id).pending_index = on;
    }

    pub(super) fn is_pending_index(&self, id: &str) -> bool {
        self.0.get(id).is_some_and(|state| state.pending_index)
    }

    pub(super) fn pending_index_count(&self) -> usize {
        self.0.values().filter(|state| state.pending_index).count()
    }

    pub(super) fn hold(&mut self, id: &str, on: bool) {
        self.entry(id).held = on;
    }

    pub(super) fn is_held(&self, id: &str) -> bool {
        self.0.get(id).is_some_and(|state| state.held)
    }

    /// The start of the wait for a collision decision.
    pub(super) fn collision_since(&mut self, id: &str) -> Instant {
        *self.entry(id).collision_since.get_or_insert_with(Instant::now)
    }

    pub(super) fn end_collision_wait(&mut self, id: &str) {
        let state = self.entry(id);
        state.collision_since = None;
        state.collision_other = None;
    }

    pub(super) fn await_collision(&mut self, id: &str, other: &str) {
        self.entry(id).collision_other = Some(other.to_string());
    }

    pub(super) fn waiting_collisions(&self) -> Vec<(String, String)> {
        self.0
            .iter()
            .filter_map(|(id, state)| Some((id.clone(), state.collision_other.clone()?)))
            .collect()
    }

    /// Schedules a reconcile. An earlier time stays.
    pub(super) fn sched(&mut self, id: &str, at: Instant) {
        let due_at = self.entry(id).reconcile_at.get_or_insert(at);
        if at < *due_at {
            *due_at = at;
        }
    }

    pub(super) fn unsched(&mut self, id: &str) {
        if let Some(state) = self.0.get_mut(id) {
            state.reconcile_at = None;
        }
    }

    pub(super) fn is_sched(&self, id: &str) -> bool {
        self.0.get(id).is_some_and(|state| state.reconcile_at.is_some())
    }

    pub(super) fn scheduled(&self) -> Vec<String> {
        self.ids(|state| state.reconcile_at.is_some())
    }

    pub(super) fn due(&self, now: Instant) -> Vec<String> {
        self.ids(|state| state.reconcile_at.is_some_and(|at| at <= now))
    }

    pub(super) fn park(&mut self, id: &str, parked: Parked) {
        self.entry(id).parked.get_or_insert(parked);
    }

    pub(super) fn unpark(&mut self, id: &str) {
        if let Some(state) = self.0.get_mut(id) {
            state.parked = None;
        }
    }

    pub(super) fn parked(&self) -> impl Iterator<Item = (&String, &Parked)> {
        self.0
            .iter()
            .filter_map(|(id, state)| state.parked.as_ref().map(|parked| (id, parked)))
    }

    /// Returns true when the file was valid before.
    pub(super) fn set_invalid(&mut self, id: &str) -> bool {
        !std::mem::replace(&mut self.entry(id).invalid, true)
    }

    pub(super) fn set_valid(&mut self, id: &str) {
        if let Some(state) = self.0.get_mut(id) {
            state.invalid = false;
        }
    }

    /// Returns false when an upload of the file runs.
    pub(super) fn start_upload(&mut self, id: &str) -> bool {
        !std::mem::replace(&mut self.entry(id).uploading, true)
    }

    pub(super) fn end_upload(&mut self, id: &str) {
        self.entry(id).uploading = false;
    }

    pub(super) fn is_downloading(&self, id: &str) -> bool {
        self.0.get(id).is_some_and(|state| state.downloading)
    }

    pub(super) fn set_downloading(&mut self, id: &str, on: bool) {
        self.entry(id).downloading = on;
    }

    pub(super) fn failed_download(&mut self, id: &str) -> &mut Option<DlFail> {
        &mut self.entry(id).failed_download
    }

    pub(super) fn due_downloads(&self, now: Instant) -> Vec<String> {
        self.ids(|state| state.failed_download.as_ref().is_some_and(|fail| now >= fail.next))
    }

    /// True when no file has a transfer, a reconcile or a delete that waits.
    pub(super) fn is_quiet(&self) -> bool {
        self.0.values().all(|state| {
            !state.uploading && !state.downloading && state.reconcile_at.is_none() && state.parked.is_none()
        })
    }
}

impl Engine {
    /// Changes the path of a record.
    pub(super) fn set_path(&mut self, id: &str, path: &str) {
        let path_key = self.path_key(path);
        let Some(file_record) = self.files.get_mut(id) else {
            return;
        };
        if self.by_key.get(&file_record.path_key) == Some(&file_record.file) {
            self.by_key.remove(&file_record.path_key);
        }
        file_record.path = path.to_string();
        file_record.path_key = path_key.clone();
        file_record.format = format_for(path, file_record.ftype);
        self.by_key.insert(path_key, id.to_string());
    }

    /// Removes a file from memory and from the store.
    pub(super) fn forget(&mut self, id: &str) -> Result<()> {
        if let Some(file_record) = self.files.get(id)
            && self.by_key.get(&file_record.path_key) == Some(&file_record.file)
        {
            self.by_key.remove(&file_record.path_key);
        }
        self.files.remove(id);
        self.docs.remove(id);
        self.store.delete_file(id)
    }

    /// Forgets the local copy of a doc, so the next load starts from the server.
    pub(super) fn drop_doc(&mut self, id: &str) -> Result<()> {
        self.docs.remove(id);
        self.files.unsched(id);
        self.files.set_valid(id);
        self.store.del_doc(id)
    }
}
