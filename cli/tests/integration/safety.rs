use super::common::*;
use std::process::Stdio;

#[test]
fn mass_delete_guard_stops_and_allow_flag_goes_through() {
    let (_s, a, b) = pair();
    for i in 0..30 {
        a.write(&format!("n/{i:02}.md"), format!("note {i}\n"));
    }
    a.write("keep.md", "keep\n");
    a.once();
    for i in 0..30 {
        std::fs::remove_file(a.path(&format!("n/{i:02}.md"))).unwrap();
    }
    let st = a.once_status(&[]);
    assert_eq!(st.code(), Some(1), "mass delete must stop");
    b.once();
    assert_eq!(b.files().len(), 31, "server must be unchanged");
    let st = a.once_status(&["--allow-mass-delete"]);
    assert!(st.success());
    assert_eq!(
        b.once_status(&[]).code(),
        Some(1),
        "remote mass delete must stop on B too"
    );
    assert_eq!(b.files().len(), 31);
    assert!(b.once_status(&["--allow-mass-delete"]).success());
    assert_eq!(b.files(), ["keep.md"]);
}

#[test]
fn missing_and_empty_root_never_look_like_delete_everything() {
    let (_s, a, b) = pair();
    for i in 0..5 {
        a.write(&format!("{i}.md"), format!("note {i}\n"));
    }
    a.once();
    for i in 0..5 {
        std::fs::remove_file(a.path(&format!("{i}.md"))).unwrap();
    }
    let st = a.once_status(&[]);
    assert_eq!(
        st.code(),
        Some(1),
        "empty root with known files must refuse"
    );
    let gone = a.folder.path().join("does-not-exist");
    let st = a.quiet(&["sync", gone.to_str().unwrap(), "--once", "--yes"]);
    assert_eq!(st.code(), Some(1));
    b.once();
    assert_eq!(b.files().len(), 5);
}

#[test]
fn wrong_passphrase_exits_3_and_stores_nothing() {
    let s = Server::start();
    let _a = Dev::new(&s, "A");
    let c = Dev::unpaired(&s, "C");
    assert!(c.pair_status(&s).success());
    let st = quiet_status(
        c.cmd()
            .arg("unlock")
            .env("OBSINK_PASSPHRASE", "not the passphrase"),
    );
    assert_eq!(st.code(), Some(3));
    assert!(!c.cfg.path().join("master.key").exists());
    let st = c.once_status(&[]);
    assert_eq!(st.code(), Some(2), "still not unlocked");
}

#[test]
fn not_paired_and_unreachable_exit_codes() {
    let mut s = Server::start();
    let d = Dev::unpaired(&s, "D");
    assert_eq!(d.once_status(&[]).code(), Some(2));
    let a = Dev::new(&s, "A");
    s.stop();
    assert_eq!(a.once_status(&[]).code(), Some(4));
}

#[test]
fn unlock_refuses_wiped_vault() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    s.wipe_vault();
    assert_eq!(a.unlock_status().code(), Some(3));
    assert!(a.cfg.path().join("master.key").exists());
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    let n: i64 = db
        .query_row("SELECT count(*) FROM vault", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "no vault was created");
}

#[test]
fn unlock_refuses_swapped_vault() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    s.wipe_vault();
    let _b = Dev::new(&s, "B");
    assert_eq!(a.unlock_status().code(), Some(3));
}

#[test]
fn server_restored_from_old_backup_pulls_new_entries() {
    let (mut s, a, b) = pair();
    s.stop();
    let backup = s.snapshot();
    s.restart();

    a.write("old.png", "written before the data loss\n");
    a.write("old.md", "note written before the data loss\n");
    a.once();
    b.once();
    assert_eq!(
        b.read("old.png").as_deref(),
        Some("written before the data loss\n")
    );
    assert_eq!(
        b.read("old.md").as_deref(),
        Some("note written before the data loss\n")
    );

    s.stop();
    s.restore(&backup);
    s.restart();

    b.once();
    a.write("after.md", "created after the restore\n");
    a.once();
    b.once();
    assert_eq!(
        b.read("after.md").as_deref(),
        Some("created after the restore\n")
    );
}

#[test]
fn first_run_on_non_empty_folder_without_yes_fails_in_scripts() {
    let (_s, a, b) = pair();
    a.write("a.md", "x\n");
    a.once();
    b.write("local.md", "mine\n");
    let st = quiet_status(
        b.cmd()
            .args(["sync", b.folder.path().to_str().unwrap(), "--once"])
            .stdin(Stdio::null()),
    );
    assert_eq!(st.code(), Some(1));
    assert!(b.exists("local.md") && !b.exists("a.md"));
    b.once();
    assert_eq!(b.files(), ["a.md", "local.md"]);
}

/// A writes `path`, syncs, deletes it and syncs again. The server has the file as deleted.
fn deleted_on_server(a: &Dev, path: &str, content: &[u8]) {
    a.write("keep.md", "keep\n");
    a.write(path, content);
    a.once();
    std::fs::remove_file(a.path(path)).unwrap();
    a.once();
}

#[test]
fn first_sync_removes_old_copy_of_deleted_note() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "gone.md", b"old text\n");
    b.write("gone.md", "old text\n");
    b.once();
    assert!(!b.exists("gone.md"));
    b.once();
    a.once();
    assert!(!a.exists("gone.md") && !b.exists("gone.md"));
    assert_eq!(b.files(), ["keep.md"]);
}

#[test]
fn recreated_note_with_same_content_is_not_an_old_copy() {
    let (_s, a, b) = pair();
    a.write("keep.md", "keep\n");
    a.write("gone.md", "same text\n");
    a.once();
    b.once();
    assert!(b.exists("gone.md"));
    std::fs::remove_file(a.path("gone.md")).unwrap();
    a.once();
    b.once();
    assert!(!b.exists("gone.md"));
    std::thread::sleep(std::time::Duration::from_millis(50));
    b.write("gone.md", "same text\n");
    b.once();
    a.once();
    assert!(b.exists("gone.md"));
    assert_eq!(a.read("gone.md").as_deref(), Some("same text\n"));
}

#[test]
fn first_sync_uploads_changed_copy_of_deleted_note() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "gone.md", b"old text\n");
    b.write("gone.md", "new text\n");
    b.once();
    a.once();
    assert_eq!(a.read("gone.md").as_deref(), Some("new text\n"));
}

#[test]
fn first_sync_removes_old_copy_of_deleted_blob() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "pic.png", b"\x89PNG old picture");
    b.write("pic.png", b"\x89PNG old picture");
    b.once();
    assert!(!b.exists("pic.png"));
    a.once();
    assert!(!a.exists("pic.png"));
}

#[test]
fn first_sync_uploads_copy_of_deleted_blob_after_gc() {
    let (s, a, b) = pair();
    deleted_on_server(&a, "pic.png", b"\x89PNG old picture");
    for e in std::fs::read_dir(s.data.path().join("blobs"))
        .unwrap()
        .flatten()
    {
        std::fs::remove_file(e.path()).unwrap();
    }
    b.write("pic.png", b"\x89PNG old picture");
    b.once();
    assert!(b.exists("pic.png"));
    a.once();
    assert_eq!(
        a.read_bytes("pic.png").as_deref(),
        Some(&b"\x89PNG old picture"[..])
    );
}

#[test]
fn first_sync_removes_old_copy_of_moved_note() {
    let (s, a, b) = pair();
    a.write("old.md", "moved text\n");
    a.once();
    std::fs::rename(a.path("old.md"), a.path("new.md")).unwrap();
    a.once();
    b.write("old.md", "moved text\n");
    b.once();
    assert_eq!(b.files(), ["new.md"]);
    assert_eq!(b.read("new.md").as_deref(), Some("moved text\n"));
    a.once();
    assert_eq!(a.files(), ["new.md"]);
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    let n: i64 = db
        .query_row("SELECT count(*) FROM files", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1, "no upload");
}

#[test]
fn new_note_with_text_of_note_on_disk_is_uploaded() {
    let (_s, a, b) = pair();
    a.write("template.md", "same text\n");
    a.once();
    b.once();
    b.write("copy.md", "same text\n");
    b.once();
    a.once();
    assert_eq!(a.read("copy.md").as_deref(), Some("same text\n"));
    assert_eq!(b.files(), ["copy.md", "template.md"]);
}

#[test]
fn empty_new_file_is_never_an_old_copy() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "empty.md", b"");
    b.write("empty.md", "");
    b.once();
    assert!(b.exists("empty.md"));
    a.once();
    assert_eq!(a.read("empty.md").as_deref(), Some(""));
}

#[test]
fn epoch_change_resets_index() {
    let (mut s, a, b) = pair();
    a.write("first.md", "first\n");
    a.once();
    b.once();
    s.stop();
    let backup = s.snapshot();
    s.restart();

    a.write("x1.md", "x1\n");
    a.write("x2.md", "x2\n");
    a.once();

    s.stop();
    let out = s.admin(&["restore", backup.path().to_str().unwrap()]);
    assert!(out.status.success(), "{out:?}");
    s.restart();

    let c = Dev::new(&s, "C");
    for i in 1..=4 {
        c.write(&format!("c{i}.md"), format!("c{i}\n"));
    }
    c.once();

    a.once();
    for i in 1..=4 {
        assert_eq!(a.read(&format!("c{i}.md")), Some(format!("c{i}\n")));
    }
    b.once();
    for i in 1..=4 {
        assert_eq!(b.read(&format!("c{i}.md")), Some(format!("c{i}\n")));
    }
}

fn find_state_db(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.is_dir() {
            if let Some(f) = find_state_db(&p) {
                return Some(f);
            }
        } else if p.file_name().is_some_and(|n| n == "state.db") {
            return Some(p);
        }
    }
    None
}

#[test]
fn bad_update_keeps_seq_and_blocks_snapshot() {
    let s = Server::start_with(&[]);
    let a = Dev::new(&s, "A");
    a.write("n.md", "first\n");
    a.once();
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    let (doc, good): (String, i64) = db
        .query_row("SELECT doc_id, seq FROM docseq", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    let bad = good + 1;
    db.execute(
        "INSERT INTO updates(doc_id, seq, data, created) VALUES(?1, ?2, ?3, 0)",
        rusqlite::params![doc, bad, vec![7u8; 64]],
    )
    .unwrap();
    db.execute("UPDATE docseq SET seq=?1 WHERE doc_id=?2", rusqlite::params![bad, doc])
        .unwrap();
    a.write("n.md", "first\nsecond\n");
    a.once();
    let top: i64 = db
        .query_row("SELECT max(seq) FROM updates WHERE doc_id=?1", [&doc], |r| r.get(0))
        .unwrap();
    assert!(top > bad, "a valid update follows the bad one");

    let b = Dev::new(&s, "B");
    b.once();
    let st = rusqlite::Connection::open(find_state_db(b.cfg.path()).expect("state.db")).unwrap();
    let seq: i64 = st
        .query_row("SELECT seq FROM docs WHERE doc=?1", [&doc], |r| r.get(0))
        .unwrap();
    assert!(seq < bad, "cursor {seq} must stay before the bad update {bad}");
    let snaps: i64 = db
        .query_row("SELECT count(*) FROM snapshots WHERE doc_id=?1", [&doc], |r| r.get(0))
        .unwrap();
    assert_eq!(snaps, 0, "no snapshot for a broken doc");
}

fn remote_delete_after_local_edit(path: &str, old: &[u8], new: &[u8], keep: bool) {
    let (_s, a, b) = pair();
    a.write("keep.md", "keep\n");
    a.write(path, old);
    a.once();
    b.once();
    if keep {
        std::thread::sleep(std::time::Duration::from_millis(50));
        b.write(path, new);
    }
    std::fs::remove_file(a.path(path)).unwrap();
    a.once();
    b.once();
    if keep {
        assert_eq!(b.read_bytes(path).as_deref(), Some(new));
        b.once();
        a.once();
        assert_eq!(a.read_bytes(path).as_deref(), Some(new));
    } else {
        assert!(!b.exists(path));
        a.once();
        assert!(!a.exists(path));
    }
}

#[test]
fn remote_delete_keeps_edited_note() {
    remote_delete_after_local_edit("n.md", b"old text\n", b"edited text\n", true);
}

#[test]
fn remote_delete_keeps_edited_blob() {
    remote_delete_after_local_edit("pic.png", b"\x89PNG old", b"\x89PNG edited", true);
}

#[test]
fn remote_delete_removes_unedited_file() {
    remote_delete_after_local_edit("n.md", b"old text\n", b"", false);
}
