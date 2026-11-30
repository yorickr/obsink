use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};
use tokio::sync::mpsc::UnboundedSender;

use crate::engine::FsEvent;
use crate::fs::{IGNORE_FILE, Root};

pub type Handle = Debouncer<RecommendedWatcher, RecommendedCache>;

fn skip_dir(rel: &str) -> bool {
    rel == ".git" || rel.starts_with(".git/") || rel == ".trash" || rel.starts_with(".trash/")
}

fn map_events(root: &Root, events: Vec<notify_debouncer_full::DebouncedEvent>) -> Vec<FsEvent> {
    let mut out = Vec::new();
    for ev in events {
        let rel = |p: &std::path::Path| root.rel(p).filter(|r| !skip_dir(r));
        let is_dir = |p: &std::path::Path| {
            std::fs::symlink_metadata(p)
                .map(|m| m.is_dir())
                .unwrap_or(false)
        };
        let kind = ev.kind;
        let paths = ev.paths.clone();
        tracing::trace!(?kind, ?paths, "fs event");
        match kind {
            EventKind::Access(_) => {}
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)) if paths.len() == 2 => {
                if let (Some(a), Some(b)) = (rel(&paths[0]), rel(&paths[1])) {
                    out.push(FsEvent::Renamed(a, b));
                } else if let Some(b) = rel(&paths[1]) {
                    out.push(FsEvent::Changed(b));
                } else if let Some(a) = rel(&paths[0]) {
                    out.push(FsEvent::Removed(a));
                }
            }
            EventKind::Modify(ModifyKind::Name(RenameMode::From)) | EventKind::Remove(_) => {
                for p in &paths {
                    if let Some(r) = rel(p) {
                        out.push(FsEvent::Removed(r));
                    }
                }
            }
            EventKind::Modify(ModifyKind::Metadata(_)) => {}
            _ => {
                for p in &paths {
                    let Some(r) = rel(p) else { continue };
                    if r == IGNORE_FILE || is_dir(p) {
                        out.push(FsEvent::Rescan);
                    } else {
                        out.push(FsEvent::Changed(r));
                    }
                }
            }
        }
    }
    out
}

pub fn start(root: Arc<Root>, tx: UnboundedSender<FsEvent>) -> Result<Handle> {
    let r2 = root.clone();
    let mut deb = new_debouncer(
        Duration::from_millis(300),
        None,
        move |res: DebounceEventResult| match res {
            Ok(events) => {
                for e in map_events(&r2, events) {
                    let _ = tx.send(e);
                }
            }
            Err(errs) => {
                for e in errs {
                    tracing::warn!("watch error: {e}");
                }
                let _ = tx.send(FsEvent::Rescan);
            }
        },
    )?;
    deb.watch(&root.path, RecursiveMode::Recursive)?;
    Ok(deb)
}
