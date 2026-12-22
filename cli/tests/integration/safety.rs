use super::common::*;
use diesel::connection::SimpleConnection;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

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
    assert_eq!(st.code(), Some(1), "empty root with known files must refuse");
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
    let st = quiet_status(c.cmd().arg("unlock").env("OBSINK_PASSPHRASE", "not the passphrase"));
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
    let n = int(&mut open_db(s.db_path()), "SELECT count(*) AS value FROM vault");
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
    assert_eq!(b.read("old.png").as_deref(), Some("written before the data loss\n"));
    assert_eq!(b.read("old.md").as_deref(), Some("note written before the data loss\n"));

    s.stop();
    s.restore(&backup);
    s.restart();

    b.once();
    a.write("after.md", "created after the restore\n");
    a.once();
    b.once();
    assert_eq!(b.read("after.md").as_deref(), Some("created after the restore\n"));
}

#[test]
fn restored_backup_resends_files_the_backup_does_not_have() {
    let (mut s, a, b) = pair();
    a.write("base.md", "base\n");
    a.once();
    b.once();
    s.stop();
    let backup = s.snapshot();
    s.restart();

    a.write("post-a.md", "written on A after the backup\n");
    b.write("post-b.md", "written on B after the backup\n");
    a.once();
    b.once();

    s.stop();
    s.restore(&backup);
    s.restart();

    a.once();
    b.once();

    let c = Dev::new(&s, "C");
    c.once();
    assert_eq!(c.read("post-a.md").as_deref(), Some("written on A after the backup\n"));
    assert_eq!(c.read("post-b.md").as_deref(), Some("written on B after the backup\n"));

    a.write("post-a.md", "edited on A after the restore\n");
    a.once();
    b.once();
    assert_eq!(b.read("post-a.md").as_deref(), Some("edited on A after the restore\n"));
}

#[test]
fn restored_backup_does_not_bring_back_a_file_deleted_after_it() {
    let (mut s, a, b) = pair();
    a.write("base.md", "base\n");
    a.write("gone.md", "gone\n");
    a.once();
    b.once();
    s.stop();
    let backup = s.snapshot();
    s.restart();

    std::fs::remove_file(a.path("gone.md")).unwrap();
    a.once();

    s.stop();
    s.restore(&backup);
    s.restart();

    a.once();
    b.once();
    assert!(b.exists("base.md"));
    assert!(!a.exists("gone.md"));
    assert!(!b.exists("gone.md"));
    let c = Dev::new(&s, "C");
    c.once();
    assert!(!c.exists("gone.md"));
}

#[test]
fn interrupted_reannounce_is_finished_on_next_sync() {
    let (mut s, a, b) = pair();
    a.write("base.md", "base\n");
    a.once();
    b.once();
    s.stop();
    let backup = s.snapshot();
    s.restart();

    a.write("post-a.md", "written on A after the backup\n");
    a.once();
    s.stop();
    s.restore(&backup);
    s.restart();

    let mut db = open_db(find_state_db(a.cfg.path()).expect("state.db"));
    db.batch_execute(&format!(
        "UPDATE files SET rev = 0; INSERT OR REPLACE INTO meta(key, value) VALUES('{}', '0');",
        obsink::keys::INDEX_REV
    ))
    .unwrap();
    drop(db);

    a.once();
    let c = Dev::new(&s, "C");
    c.once();
    assert_eq!(c.read("post-a.md").as_deref(), Some("written on A after the backup\n"));
    assert!(b.exists("base.md"));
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

/// Runs `sync --once` in a pseudo terminal and answers the prompt with `answer`. Returns the output.
fn once_on_terminal(d: &Dev, answer: &str) -> String {
    use std::io::Write;
    let mut c = d.cmd();
    c.args(["sync", d.folder.path().to_str().unwrap(), "--once", "--yes"]);
    let line = std::iter::once(c.get_program())
        .chain(c.get_args())
        .map(|a| format!("'{}'", a.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ");
    let mut s = std::process::Command::new("script");
    if cfg!(target_os = "macos") {
        s.args(["-q", "/dev/null", "sh", "-c", &line]);
    } else {
        s.args(["-qec", &line, "/dev/null"]);
    }
    for (k, v) in c.get_envs() {
        match v {
            Some(v) => s.env(k, v),
            None => s.env_remove(k),
        };
    }
    let mut child = s
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    std::thread::sleep(std::time::Duration::from_secs(2));
    let _ = stdin.write_all(format!("{answer}\n").as_bytes());
    let out = child.wait_with_output().unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn old_copy_of_deleted_file_asks() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "gone.md", b"old text\n");
    b.write("gone.md", "old text\n");
    let st = b.once_status(&[]);
    assert!(st.success());
    assert_eq!(b.read("gone.md").as_deref(), Some("old text\n"), "stays");
    a.once();
    assert!(!a.exists("gone.md"), "not uploaded");
    let out = b.cmd().arg("status").output().unwrap();
    let out = String::from_utf8_lossy(&out.stdout);
    assert!(out.contains("gone.md"), "status lists it: {out}");
}

#[test]
fn old_copy_of_deleted_file_answer_no_syncs_as_new_file() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "gone.md", b"old text\n");
    b.write("gone.md", "old text\n");
    let out = once_on_terminal(&b, "n");
    assert!(out.contains("old copy"), "prompt shown: {out}");
    assert_eq!(b.read("gone.md").as_deref(), Some("old text\n"));
    a.once();
    assert_eq!(a.read("gone.md").as_deref(), Some("old text\n"));
}

#[test]
fn old_copy_of_deleted_file_answer_yes_removes_it() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "gone.md", b"old text\n");
    b.write("gone.md", "old text\n");
    let out = once_on_terminal(&b, "y");
    assert!(out.contains("old copy"), "prompt shown: {out}");
    assert!(!b.exists("gone.md"));
    a.once();
    assert!(!a.exists("gone.md"));
}

#[test]
fn old_copy_of_moved_file_is_removed() {
    let (_s, a, b) = pair();
    a.write("old.md", "moved text\n");
    a.once();
    std::fs::rename(a.path("old.md"), a.path("new.md")).unwrap();
    a.once();
    b.write("old.md", "moved text\n");
    b.once();
    assert_eq!(b.files(), ["new.md"]);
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
fn old_copy_of_deleted_blob_asks() {
    let (_s, a, b) = pair();
    deleted_on_server(&a, "pic.png", b"\x89PNG old picture");
    b.write("pic.png", b"\x89PNG old picture");
    b.once();
    assert!(b.exists("pic.png"));
    a.once();
    assert!(!a.exists("pic.png"));
}

#[test]
fn first_sync_uploads_copy_of_deleted_blob_after_gc() {
    let (s, a, b) = pair();
    deleted_on_server(&a, "pic.png", b"\x89PNG old picture");
    for e in std::fs::read_dir(s.data.path().join("blobs")).unwrap().flatten() {
        std::fs::remove_file(e.path()).unwrap();
    }
    b.write("pic.png", b"\x89PNG old picture");
    b.once();
    assert!(b.exists("pic.png"));
    a.once();
    assert_eq!(a.read_bytes("pic.png").as_deref(), Some(&b"\x89PNG old picture"[..]));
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
    let n = int(&mut open_db(s.db_path()), "SELECT count(*) AS value FROM files");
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
    let mut db = open_db(s.db_path());
    let doc = texts(&mut db, "SELECT doc_id AS value FROM docseq").remove(0);
    let bad = int(&mut db, "SELECT seq AS value FROM docseq") + 1;
    db.batch_execute(&format!(
        "INSERT INTO updates(doc_id, seq, data, created) VALUES('{doc}', {bad}, x'{}', 0);
         UPDATE docseq SET seq = {bad} WHERE doc_id = '{doc}';",
        "07".repeat(64)
    ))
    .unwrap();
    a.write("n.md", "first\nsecond\n");
    a.once();
    let top = int(
        &mut db,
        &format!("SELECT max(seq) AS value FROM updates WHERE doc_id = '{doc}'"),
    );
    assert!(top > bad, "a valid update follows the bad one");

    let b = Dev::new(&s, "B");
    b.once();
    let mut st = open_db(find_state_db(b.cfg.path()).expect("state.db"));
    let seq = int(&mut st, &format!("SELECT seq AS value FROM docs WHERE doc = '{doc}'"));
    assert!(seq < bad, "cursor {seq} must stay before the bad update {bad}");
    let snaps = int(
        &mut db,
        &format!("SELECT count(*) AS value FROM snapshots WHERE doc_id = '{doc}'"),
    );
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

#[test]
fn mass_delete_thresholds_come_from_settings_file() {
    const SETTINGS: &str = ".obsidian/obsink-settings.json";
    let (_s, a, b) = pair();
    a.write(SETTINGS, r#"{"massDelete":{"fileCount":3}}"#);
    for i in 0..30 {
        a.write(&format!("n/{i:02}.md"), format!("note {i}\n"));
    }
    a.once();
    b.once();
    for i in 0..4 {
        std::fs::remove_file(a.path(&format!("n/{i:02}.md"))).unwrap();
    }
    assert_eq!(
        a.once_status(&[]).code(),
        Some(1),
        "4 deletes are more than fileCount 3"
    );
    a.write(SETTINGS, r#"{"massDelete":{"fileCount":4}}"#);
    assert!(a.once_status(&[]).success());
}

#[cfg(unix)]
#[test]
fn an_unreadable_folder_is_not_a_delete() {
    use std::os::unix::fs::PermissionsExt;
    let (_s, a, b) = pair();
    a.write("sub/note.md", "note\n");
    a.write("sub/pic.png", "picture");
    a.write("keep.md", "keep\n");
    a.once();
    let mode = |bits| std::fs::set_permissions(a.path("sub"), std::fs::Permissions::from_mode(bits)).unwrap();
    mode(0o000);
    let st = a.once_status(&[]);
    mode(0o755);
    assert_eq!(st.code(), Some(1), "the scan must stop");
    b.once();
    assert_eq!(b.files().len(), 3, "nothing is deleted on the other device");
}

#[test]
fn live_remote_mass_delete_stops_a_running_sync() {
    let (_s, a, mut b) = pair();
    for i in 0..30 {
        a.write(&format!("n/{i:02}.md"), format!("note {i}\n"));
    }
    a.write("keep.md", "keep\n");
    a.once();
    b.start();
    b.wait_contains("n/29.md", "note 29");
    b.wait_log("initial sync done", Duration::from_secs(20));
    for i in 0..30 {
        std::fs::remove_file(a.path(&format!("n/{i:02}.md"))).unwrap();
    }
    assert!(a.once_status(&["--allow-mass-delete"]).success());
    b.wait_log("would be deleted", Duration::from_secs(20));
    assert_eq!(b.stop().and_then(|status| status.code()), Some(1));
    assert_eq!(b.files().len(), 31);
}

/// An editor that saves all the time changes the file during every merge.
#[test]
fn a_file_that_changes_during_every_read_is_not_overwritten() {
    let (_s, mut a, mut b) = pair();
    a.start();
    b.start();
    // Long enough that one merge takes longer than the pause between two saves.
    let body: String = (0..5000).map(|i| format!("line {i}\n")).collect();
    let note = |head: &str, tail: &str| format!("{head}\n{body}{tail}\n");
    a.write("n.md", note("head", "tail"));
    b.expect_file("n.md", &note("head", "tail"));

    let stop = AtomicBool::new(false);
    let (path, tmp) = (b.path("n.md"), b.cfg.path().join("editor.tmp"));
    let (saves, overwritten) = std::thread::scope(|scope| {
        let editor = scope.spawn(|| {
            let mut saves = 0;
            let mut overwritten = false;
            while !stop.load(Ordering::Relaxed) {
                saves += 1;
                std::fs::write(&tmp, note(&format!("head {saves}"), "tail")).unwrap();
                std::fs::rename(&tmp, &path).unwrap();
                std::thread::sleep(Duration::from_millis(1));
                overwritten |= std::fs::read_to_string(&path).unwrap().contains("REMOTE");
            }
            (saves, overwritten)
        });
        std::thread::sleep(Duration::from_millis(500));
        a.write("n.md", note("head", "REMOTE"));
        std::thread::sleep(Duration::from_secs(3));
        stop.store(true, Ordering::Relaxed);
        editor.join().unwrap()
    });
    assert!(!overwritten, "the CLI wrote a file that was being edited");

    let merged = note(&format!("head {saves}"), "REMOTE");
    b.expect_file("n.md", &merged);
    a.expect_file("n.md", &merged);
    a.stop();
    b.stop();
}
