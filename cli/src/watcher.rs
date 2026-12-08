use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};
use tokio::sync::mpsc::UnboundedSender;

use crate::engine::FsEvent;
use crate::fs::{IGNORE_FILE, Root};
use crate::paths::dir_of;

const DEBOUNCE: Duration = Duration::from_millis(300);

pub type Handle = Debouncer<RecommendedWatcher, RecommendedCache>;

fn map_event(root: &Root, kind: EventKind, paths: &[std::path::PathBuf], out: &mut Vec<FsEvent>) {
    let is_dir = |path: &std::path::Path| {
        std::fs::symlink_metadata(path)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
    };
    let rel = |path: &std::path::Path| {
        root.rel(path).filter(|found| {
            let dir = if is_dir(path) { found } else { dir_of(found) };
            dir.is_empty() || !root.skips_dir(dir)
        })
    };
    match kind {
        EventKind::Access(_) => {}
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) if paths.len() == 2 => {
            match (rel(&paths[0]), rel(&paths[1])) {
                (Some(from), Some(to)) => out.push(FsEvent::Renamed(from, to)),
                (_, Some(to)) => out.push(FsEvent::Changed(to)),
                (Some(from), None) => out.push(FsEvent::Removed(from)),
                (None, None) => {}
            }
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) | EventKind::Remove(_) => {
            out.extend(paths.iter().filter_map(|path| rel(path)).map(FsEvent::Removed));
        }
        EventKind::Modify(ModifyKind::Metadata(_)) => {}
        _ => {
            for path in paths {
                let Some(found) = rel(path) else { continue };
                if found == IGNORE_FILE || is_dir(path) {
                    out.push(FsEvent::Rescan);
                } else {
                    out.push(FsEvent::Changed(found));
                }
            }
        }
    }
}

fn map_events(root: &Root, events: Vec<notify_debouncer_full::DebouncedEvent>) -> Vec<FsEvent> {
    let mut out = Vec::new();
    for event in events {
        tracing::trace!(kind = ?event.kind, paths = ?event.paths, "fs event");
        map_event(root, event.kind, &event.paths, &mut out);
    }
    out
}

pub fn start(root: Arc<Root>, sender: UnboundedSender<FsEvent>) -> Result<Handle> {
    let res_two = root.clone();
    let mut deb = new_debouncer(
        DEBOUNCE,
        None,
        move |outcome: DebounceEventResult| match outcome {
            Ok(events) => {
                for event in map_events(&res_two, events) {
                    let _ = sender.send(event);
                }
            }
            Err(errs) => {
                for event in errs {
                    tracing::warn!("watch error: {event}");
                }
                let _ = sender.send(FsEvent::Rescan);
            }
        },
    )?;
    deb.watch(&root.path, RecursiveMode::Recursive)?;
    Ok(deb)
}
