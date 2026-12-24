//! Tests of engine steps that need no server.

use super::*;
use crate::config::{Config, Pairing};

fn engine_in(dir: &std::path::Path) -> Engine {
    let root = dir.join("vault");
    std::fs::create_dir_all(&root).unwrap();
    let config = Config::new(Some(dir.join("config")));
    std::fs::create_dir_all(dir.join("config")).unwrap();
    config
        .save_pairing(&Pairing {
            server: "http://127.0.0.1:1".to_string(),
            device_id: "test".to_string(),
            device_name: "test".to_string(),
            method: "device_key".to_string(),
            oidc: None,
        })
        .unwrap();
    Engine::new(EngineCfg {
        root,
        state_db: dir.join("state.db"),
        device_name: "test".to_string(),
        base_url: "http://127.0.0.1:1".to_string(),
        auth: crate::auth::Auth::load(&config).unwrap(),
        codec: Codec::new(&[0; 32]),
        once: true,
        yes: true,
        allow_mass_delete: false,
        interactive: false,
        max_parallel: 1,
        compact_after: 100,
        pull_batch: 100,
        action: None,
    })
    .unwrap()
}

/// A new local file that no reconcile has written or read yet. Returns its ID.
async fn local_file(engine: &mut Engine, path: &str, text: &str) -> String {
    engine.root.write_atomic(path, text.as_bytes()).unwrap();
    let classified = classify(path, &engine.rules).unwrap();
    let file_stat = engine.root.stat(path).unwrap().unwrap();
    engine.register_local(path, classified, file_stat).await.unwrap();
    let id = engine
        .files
        .values()
        .find(|record| record.path == path)
        .unwrap()
        .file
        .clone();
    engine.load_doc(&id).unwrap();
    id
}

#[tokio::test]
async fn a_file_that_changes_during_every_read_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let note = |head: &str, tail: &str| format!("{head}\nmiddle\n{tail}\n");
    let id = local_file(&mut engine, "n.md", &note("head", "tail")).await;
    engine.docs.get_mut(&id).unwrap().has_cursor = true;
    engine.reconcile(&id).await.unwrap();
    assert!(apply_file(
        &engine.docs[&id].doc,
        Format::Md,
        &note("head", "REMOTE"),
        REMOTE
    ));
    engine.persist_doc(&id).unwrap();

    let file_record = engine.files[&id].clone();
    let mut read = Some(engine.root.read("n.md").unwrap());
    let mut earlier = None;
    for attempt in 1..=4 {
        // The editor saves after the read and before the write.
        let saved = note(&format!("head {attempt}"), "tail");
        engine.root.write_atomic("n.md", saved.as_bytes()).unwrap();
        let pass = engine
            .reconcile_pass(&id, &file_record, Format::Md, &mut read, earlier.as_ref())
            .unwrap();
        assert_eq!(engine.root.read("n.md").unwrap(), saved.as_bytes());
        assert!(!matches!(pass, Pass::Done));
        assert!(matches!(pass, Pass::Skip) == (attempt == 4));
        if let Pass::Retry(next) = pass {
            earlier = Some(next);
        }
    }

    engine.reconcile(&id).await.unwrap();
    assert_eq!(engine.root.read("n.md").unwrap(), note("head 4", "REMOTE").as_bytes());
}

/// Reconciles from `read`, the bytes that were read. The disk may hold newer text.
fn reconcile_from(engine: &mut Engine, id: &str, read: Vec<u8>) {
    let file_record = engine.files[id].clone();
    let format = file_record.format.unwrap();
    assert!(engine.reconcile_disk(id, &file_record, format, Some(read)).unwrap());
}

fn canvas(first: &str, last: &str) -> String {
    let node = |id: &str, text: &str| {
        format!(r#"{{"id":"{id}","type":"text","text":"{text}","x":0,"y":0,"width":1,"height":1}}"#)
    };
    format!(
        "{{\n\t\"nodes\":[\n\t\t{},\n\t\t{},\n\t\t{}\n\t],\n\t\"edges\":[]\n}}",
        node("a", first),
        node("b", "two"),
        node("c", last)
    )
}

#[tokio::test]
async fn a_canvas_that_changes_during_a_write_keeps_the_remote_change() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let id = local_file(&mut engine, "c.canvas", &canvas("one", "three")).await;
    let read = engine.root.read("c.canvas").unwrap();
    reconcile_from(&mut engine, &id, read.clone());
    assert!(apply_file(
        &engine.docs[&id].doc,
        Format::Canvas,
        &canvas("one REMOTE", "three"),
        REMOTE
    ));
    // The file changes after it was read and before it is written.
    let edited = canvas("one", "three LOCAL");
    engine.root.write_atomic("c.canvas", edited.as_bytes()).unwrap();
    reconcile_from(&mut engine, &id, read);
    let written = String::from_utf8(engine.root.read("c.canvas").unwrap()).unwrap();
    assert!(
        written.contains("one REMOTE") && written.contains("three LOCAL"),
        "{written}"
    );
}

#[tokio::test]
async fn a_disk_edit_after_two_files_are_joined_keeps_the_keys_of_the_other() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let id = local_file(&mut engine, "d.json", "{\n  \"mine\": 1\n}\n").await;
    // As after a join: the file that takes over was never written or read here, and its doc holds the
    // keys of the other device.
    engine.files.get_mut(&id).unwrap().last_hash = None;
    engine.store.meta_set(&base_key(&id), "").unwrap();
    assert!(apply_file(
        &engine.docs[&id].doc,
        Format::Json,
        "{\"other\": 2}",
        REMOTE
    ));
    let file_record = engine.files[&id].clone();
    engine.merge_into_disk(&file_record).unwrap();
    // The disk changes before the joined content is written.
    engine.root.write_atomic("d.json", b"{\n  \"mine\": 3\n}\n").unwrap();
    let read = engine.root.read("d.json").unwrap();
    reconcile_from(&mut engine, &id, read);
    let written: serde_json::Value = serde_json::from_slice(&engine.root.read("d.json").unwrap()).unwrap();
    assert_eq!(written, serde_json::json!({"mine": 3, "other": 2}));
}

#[tokio::test]
async fn a_remote_delete_counts_only_when_it_is_new_and_the_file_was_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let id = local_file(&mut engine, "n.md", "n\n").await;
    let delete = |rev| Entry {
        file: id.clone(),
        kind: EntryType::Known(FileType::Note),
        path_key: String::new(),
        meta: String::new(),
        blob: None,
        deleted: true,
        rev: Some(rev),
    };
    let record = engine.files.get_mut(&id).unwrap();
    record.rev = 7;
    record.last_hash = Some(sha256_hex(b"n\n"));
    engine.drop_unsent(&id).unwrap();
    engine.files.set_pending_index(&id, false);
    assert!(engine.counts_as_delete(&delete(8)));
    assert!(!engine.counts_as_delete(&delete(7)), "an old delete");
    engine.files.set_pending_index(&id, true);
    assert!(
        !engine.counts_as_delete(&delete(8)),
        "a delete that waits for an unsent index change"
    );
    engine.files.set_pending_index(&id, false);
    engine.root.write_atomic("n.md", b"edit\n").unwrap();
    assert!(!engine.counts_as_delete(&delete(8)), "a file with an unsent edit");
    engine.files.get_mut(&id).unwrap().last_hash = None;
    engine.root.remove_file("n.md").unwrap();
    assert!(
        !engine.counts_as_delete(&delete(8)),
        "a file that was never on the disk"
    );
}

/// A synced note with nothing left to send, and the record that a delete from another device gives it.
async fn synced_note(engine: &mut Engine, text: &str) -> (Rec, Rec) {
    let id = local_file(engine, "n.md", text).await;
    engine.drop_unsent(&id).unwrap();
    engine.files.set_pending_index(&id, false);
    engine.docs.get_mut(&id).unwrap().has_cursor = true;
    let record = engine.files.get_mut(&id).unwrap();
    record.last_hash = Some(sha256_hex(text.as_bytes()));
    let old = record.clone();
    let mut deleted = old.clone();
    deleted.deleted = true;
    deleted.rev = old.rev + 1;
    (old, deleted)
}

#[cfg(unix)]
#[tokio::test]
async fn a_remote_delete_keeps_a_file_that_cannot_be_read() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let (old, mut deleted) = synced_note(&mut engine, "n\n").await;
    let path = dir.path().join("vault/n.md");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    assert!(engine.replace_previous(&old, &mut deleted).is_err());
    assert!(path.exists());
}

#[tokio::test]
async fn a_remote_delete_writes_the_doc_text_before_it_keeps_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let (old, mut deleted) = synced_note(&mut engine, "one\ntwo\n").await;
    // A change that reached the doc and not the disk, and then an edit on the disk.
    assert!(apply_file(
        &engine.docs[&old.file].doc,
        Format::Md,
        "one\ntwo doc\n",
        REMOTE
    ));
    engine.root.write_atomic("n.md", b"one disk\ntwo\n").unwrap();
    engine.replace_previous(&old, &mut deleted).unwrap();
    assert_eq!(engine.root.read("n.md").unwrap(), b"one disk\ntwo doc\n");
}

#[tokio::test]
async fn an_edited_file_of_a_delete_on_an_excluded_path_gets_the_old_copy_check() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let (old, mut deleted) = synced_note(&mut engine, "n\n").await;
    // Another note with the text of the edit. Its file is gone here, so the edited file looks moved from it.
    let other = local_file(&mut engine, "m.md", "moved\n").await;
    engine.docs.get_mut(&other).unwrap().has_cursor = true;
    engine.root.remove_file("m.md").unwrap();
    engine.root.write_atomic("n.md", b"moved\n").unwrap();

    engine.rules.allow = compile_allowlist(&[".obsidian/**".to_string()]).unwrap();
    engine.replace_previous(&old, &mut deleted).unwrap();
    engine.files.insert(old.file.clone(), deleted);
    engine.rules.allow = Rules::default().allow;

    let classified = classify("n.md", &engine.rules).unwrap();
    let file_stat = engine.root.stat("n.md").unwrap().unwrap();
    engine.create_local("n.md", classified, file_stat).await.unwrap();
    assert!(engine.root.is_gone("n.md"));
}

/// An attachment that this device synced. Returns its ID.
async fn synced_attachment(engine: &mut Engine, path: &str) -> String {
    engine.root.write_atomic(path, b"v1").unwrap();
    let classified = classify(path, &engine.rules).unwrap();
    let file_stat = engine.root.stat(path).unwrap().unwrap();
    engine.register_local(path, classified, file_stat).await.unwrap();
    let id = engine.id_by_path(path).unwrap();
    let record = engine.files.get_mut(&id).unwrap();
    record.blob = Some("first".to_string());
    record.synced_blob = Some("first".to_string());
    record.last_hash = Some(sha256_hex(b"v1"));
    record.blob_pending = false;
    id
}

#[tokio::test]
async fn a_new_remote_version_does_not_bring_back_an_attachment_that_was_deleted_here() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = engine_in(dir.path());
    let id = synced_attachment(&mut engine, "p.png").await;
    engine.root.remove_file("p.png").unwrap();
    engine.files.get_mut(&id).unwrap().blob = Some("second".to_string());
    engine.on_remote_blob(&id).await.unwrap();
    assert!(!engine.files.is_downloading(&id));
}
