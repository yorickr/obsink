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
