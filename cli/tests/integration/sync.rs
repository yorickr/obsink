use super::common::*;
use diesel::connection::SimpleConnection;
use std::process::Stdio;
use std::time::{Duration, Instant};

#[test]
fn two_clis_sync_every_file_type_both_ways() {
    let (_s, mut a, mut b) = pair();
    a.start();
    b.start();
    let png: Vec<u8> = (0..20_000u32).map(|i| (i * 7 % 251) as u8).collect();
    a.write("Notes/n.md", "---\ntitle: A\ntags:\n  - x\n---\nbody text\n");
    a.write("board.canvas", "{\n\t\"nodes\":[\n\t\t{\"id\":\"n1\",\"type\":\"text\",\"text\":\"hi\",\"x\":0,\"y\":0,\"width\":10,\"height\":10}\n\t],\n\t\"edges\":[]\n}");
    a.write("data/d.json", "{\"a\":1,\"nested\":{\"b\":[1,2]}}");
    a.write("data/c.yaml", "key: value\nlist:\n  - a\n  - b\n");
    a.write("view.base", "filters:\n  and: []\n");
    a.write("img/p.png", &png);
    a.write(".obsidian/app.json", "{\"vimMode\":true}");
    a.write(".obsidian/snippets/x.css", "body { color: red; }\n");
    wait_for("all files on B", T, || {
        a.files().iter().all(|f| b.exists(f)) && b.files().len() == a.files().len()
    });
    wait_for("content on B", T, || {
        b.read("Notes/n.md").as_deref() == Some("---\ntitle: A\ntags:\n  - x\n---\nbody text\n")
            && b.read_bytes("img/p.png").as_deref() == Some(&png[..])
            && json_eq(
                &b.read("board.canvas").unwrap_or_default(),
                &a.read("board.canvas").unwrap_or_default(),
            )
            && json_eq(
                &b.read("data/d.json").unwrap_or_default(),
                &a.read("data/d.json").unwrap_or_default(),
            )
            && b.read("data/c.yaml").as_deref() == Some("key: value\nlist:\n  - a\n  - b\n")
            && b.read(".obsidian/snippets/x.css").as_deref() == Some("body { color: red; }\n")
            && json_eq(&b.read(".obsidian/app.json").unwrap_or_default(), "{\"vimMode\":true}")
    });
    assert!(json_eq(
        &b.read("board.canvas").unwrap(),
        &a.read("board.canvas").unwrap()
    ));
    assert!(json_eq(
        &b.read("data/d.json").unwrap(),
        &a.read("data/d.json").unwrap()
    ));
    assert_eq!(b.read("data/c.yaml").unwrap(), "key: value\nlist:\n  - a\n  - b\n");
    assert_eq!(b.read(".obsidian/snippets/x.css").unwrap(), "body { color: red; }\n");
    assert!(json_eq(&b.read(".obsidian/app.json").unwrap(), "{\"vimMode\":true}"));

    b.write("Notes/n.md", "---\ntitle: A\ntags:\n  - x\n---\nbody text from B\n");
    b.write("data/d.json", "{\"a\":2,\"nested\":{\"b\":[1,2]},\"new\":true}");
    b.write("data/b-new.md", "created on B\n");
    wait_for("B edits on A", T, || {
        a.read("Notes/n.md").is_some_and(|t| t.contains("from B"))
            && a.read("data/d.json")
                .is_some_and(|t| json_eq(&t, "{\"a\":2,\"nested\":{\"b\":[1,2]},\"new\":true}"))
            && a.read("data/b-new.md").as_deref() == Some("created on B\n")
    });
    a.write(
        "Notes/n.md",
        "---\ntitle: Changed\ntags:\n  - x\n---\nbody text from B\n",
    );
    b.wait_contains("Notes/n.md", "title: Changed");
    a.stop();
    b.stop();
}

#[test]
fn text_merges_when_both_edit_offline() {
    let (_s, a, b) = pair();
    a.write("m.md", "line1\nline2\nline3\n");
    a.once();
    b.once();
    assert_eq!(b.read("m.md").unwrap(), "line1\nline2\nline3\n");
    a.write("m.md", "line1 A\nline2\nline3\n");
    b.write("m.md", "line1\nline2\nline3 B\n");
    a.once();
    b.once();
    a.once();
    for d in [&a, &b] {
        let t = d.read("m.md").unwrap();
        assert!(t.contains("line1 A") && t.contains("line3 B"), "{}: {t:?}", d.name);
    }
    assert_eq!(a.read("m.md"), b.read("m.md"));
    assert_eq!(a.files(), ["m.md"]);
}

#[test]
fn live_reconnect_after_server_restart_keeps_both_edits() {
    let (mut s, mut a, mut b) = pair();
    a.write("r.md", "one\ntwo\nthree\n");
    a.start();
    b.start();
    wait_for("file on B", T, || b.exists("r.md"));
    s.stop();
    a.wait_log("disconnected", T);
    a.write("r.md", "one A\ntwo\nthree\n");
    b.write("r.md", "one\ntwo\nthree B\n");
    std::thread::sleep(Duration::from_millis(900));
    s.restart();
    wait_for("merge on both", Duration::from_secs(40), || {
        let (x, y) = (a.read("r.md").unwrap_or_default(), b.read("r.md").unwrap_or_default());
        x == y && x.contains("one A") && x.contains("three B")
    });
}

#[test]
fn rename_and_concurrent_edit_merge() {
    let (_s, a, b) = pair();
    a.write("old.md", "line\n");
    a.once();
    b.once();
    std::fs::create_dir_all(a.path("folder")).unwrap();
    std::fs::rename(a.path("old.md"), a.path("folder/new.md")).unwrap();
    b.write("old.md", "line plus\n");
    a.once();
    b.once();
    a.once();
    for d in [&a, &b] {
        assert_eq!(d.read("folder/new.md").as_deref(), Some("line plus\n"), "{}", d.name);
        assert!(!d.exists("old.md"), "{}: old.md still there", d.name);
    }
}

/// Both devices write `same.md` offline and sync a, b, a.
fn same_path_on_both(a: &Dev, b: &Dev, path: &str) {
    same_path_with(a, b, path, "from A\n", "from B\n");
}

fn same_path_with(a: &Dev, b: &Dev, path: &str, ca: &str, cb: &str) {
    a.write("seed.md", "seed\n");
    a.once();
    b.once();
    a.write(path, ca);
    b.write(path, cb);
    a.once();
    b.once();
    a.once();
}

fn conflicts(d: &Dev, args: &[&str]) -> (bool, String) {
    let out = d.cmd().arg("conflicts").args(args).output().unwrap();
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr),
    )
}

fn conflicts_on(d: &Dev, sub: &str, rel: &str) -> (bool, String) {
    conflicts(d, &[sub, d.path(rel).to_str().unwrap()])
}

fn conflicts_listing(d: &Dev) -> String {
    let (ok, out) = conflicts(d, &["list", d.folder.path().to_str().unwrap()]);
    assert!(ok, "{out}");
    out
}

fn visible(d: &Dev) -> Vec<String> {
    d.files().into_iter().filter(|f| f != "seed.md").collect()
}

#[test]
fn same_path_created_on_both_sides_makes_a_conflict_file() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    for d in [&a, &b] {
        let files: Vec<String> = d.files().into_iter().filter(|f| f != "seed.md").collect();
        assert_eq!(files.len(), 2, "{}: {files:?}", d.name);
        assert!(
            files.contains(&"same.md".to_string()) && files.contains(&"same (conflict B).md".to_string()),
            "{}: {files:?}",
            d.name
        );
        assert_eq!(d.read("same.md").as_deref(), Some("from A\n"));
        assert_eq!(d.read("same (conflict B).md").as_deref(), Some("from B\n"));
    }
}

#[test]
fn same_path_with_identical_notes_makes_no_conflict_file() {
    let (_s, a, b) = pair();
    same_path_with(&a, &b, "same.md", "same\n", "same\n");
    for d in [&a, &b] {
        assert_eq!(visible(d), ["same.md"], "{}", d.name);
        assert_eq!(d.read("same.md").as_deref(), Some("same\n"));
        assert_eq!(conflicts_listing(d).trim(), "no pending conflicts");
    }
}

#[test]
fn same_path_with_json_on_both_sides_merges_the_keys() {
    let (_s, a, b) = pair();
    same_path_with(&a, &b, "data.json", "{\"a\": 1}\n", "{\"b\": 2}\n");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d), ["data.json"], "{}", d.name);
        d.expect_json("data.json", "{\"a\": 1, \"b\": 2}");
    }
}

#[test]
fn conflicts_list_and_diff_show_the_pending_conflict() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    assert_eq!(conflicts_listing(&a).trim(), "no pending conflicts");
    let list = conflicts_listing(&b);
    assert!(
        list.contains("same.md") && list.contains("same (conflict B).md"),
        "{list}"
    );
    let (ok, diff) = conflicts_on(&b, "diff", "same.md");
    assert!(ok, "{diff}");
    assert!(diff.contains("-from A") && diff.contains("+from B"), "{diff}");
}

#[test]
fn conflicts_keep_mine_leaves_one_file_with_my_content() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    let (ok, out) = conflicts_on(&b, "keep-mine", "same.md");
    assert!(ok, "{out}");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d), ["same.md"], "{}", d.name);
        assert_eq!(d.read("same.md").as_deref(), Some("from B\n"));
    }
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");
}

#[test]
fn conflicts_keep_theirs_deletes_the_conflict_copy() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    let (ok, out) = conflicts_on(&b, "keep-theirs", "same (conflict B).md");
    assert!(ok, "{out}");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d), ["same.md"], "{}", d.name);
        assert_eq!(d.read("same.md").as_deref(), Some("from A\n"));
    }
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");
}

#[test]
fn conflicts_keep_both_keeps_the_files_and_clears_the_entry() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    let (ok, out) = conflicts_on(&b, "keep-both", "same.md");
    assert!(ok, "{out}");
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d).len(), 2, "{}", d.name);
    }
}

#[test]
fn pending_conflict_clears_when_the_other_device_deletes_a_file() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    assert!(conflicts_listing(&b).contains("same.md"));
    std::fs::remove_file(a.path("same.md")).unwrap();
    a.once();
    b.once();
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");
}

#[test]
fn log_shows_a_conflict_with_the_device_and_the_other_device() {
    let (_s, a, b) = pair();
    same_path_on_both(&a, &b, "same.md");
    let log = |d: &Dev, args: &[&str]| {
        let out = d.cmd().arg("log").args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    for d in [&a, &b] {
        let all = log(d, &["--kind", "conflict"]);
        let lines: Vec<&str> = all.lines().collect();
        assert_eq!(lines.len(), 1, "{}: {all}", d.name);
        assert!(lines[0].contains("  B  conflict  same (conflict B).md"), "{all}");
        assert!(lines[0].contains("other device A"), "{all}");
        assert!(log(d, &["--kind", "conflict", "--device", "A"]).is_empty());
        assert_eq!(log(d, &["--kind", "conflict", "--device", "B"]), all);
        assert_eq!(log(d, &["--kind", "conflict", "--since", "1h"]), all);
        assert!(log(d, &["--since", "1h"]).lines().any(|l| l.contains("  push  ")));
    }
    let bad = a.cmd().args(["log", "--since", "soon"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
    let bogus = a.cmd().args(["log", "--kind", "bogus"]).output().unwrap();
    assert!(!bogus.status.success());
    assert!(bogus.stdout.is_empty());
}

#[test]
fn same_json_on_both_sides_is_adopted_not_duplicated() {
    let (_s, a, b) = pair();
    a.write("seed.md", "seed\n");
    a.once();
    b.once();
    a.write("s.json", "{\"a\":1}");
    b.write("s.json", "{\"b\":2}");
    a.once();
    b.once();
    a.once();
    assert_eq!(a.files(), ["s.json", "seed.md"]);
    assert_eq!(b.files(), ["s.json", "seed.md"]);
    assert!(json_eq(&a.read("s.json").unwrap(), &b.read("s.json").unwrap()));
    assert!(a.read("s.json").unwrap().contains("\"b\""));
}

#[test]
fn restart_after_kill_while_offline_loses_nothing() {
    let (mut s, mut a, b) = pair();
    a.start();
    s.stop();
    a.wait_log("disconnected", T);
    a.write("crash.md", "written while offline\n");
    a.write("crash2.md", "second\n");
    std::thread::sleep(Duration::from_millis(1200));
    a.kill9();
    s.restart();
    a.start();
    a.stop();
    b.once();
    assert_eq!(
        b.read("crash.md").as_deref(),
        Some("written while offline\n"),
        "{}",
        a.log_text()
    );
    assert_eq!(b.read("crash2.md").as_deref(), Some("second\n"));
}

#[test]
fn restart_after_kill_right_after_write_converges() {
    let (_s, mut a, b) = pair();
    a.write("x.md", "base\n");
    a.start();
    for i in 0..5 {
        a.write("x.md", format!("base\nedit {i}\n"));
        std::thread::sleep(Duration::from_millis(350 + i * 30));
        a.kill9();
        a.start();
    }
    a.stop();
    b.once();
    assert_eq!(b.read("x.md"), a.read("x.md"));
    assert!(b.read("x.md").unwrap().contains("edit 4"));
}

#[test]
fn cli_write_does_not_echo_and_real_edit_after_it_is_kept() {
    let (_s, mut a, mut b) = pair();
    a.write("e.md", "base\n");
    a.start();
    b.start();
    wait_for("base on B", T, || b.exists("e.md"));
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(
        b.count_log("push update"),
        0,
        "B pushed after only receiving:\n{}",
        b.log_text()
    );
    assert_eq!(b.count_log("push index entry"), 0);
    for i in 0..6 {
        a.write("e.md", format!("base\nremote {i}\n"));
        let needle = format!("remote {i}");
        b.wait_contains("e.md", &needle);
        let cur = b.read("e.md").unwrap();
        b.write("e.md", format!("{cur}local {i}\n"));
        wait_for("both on A", T, || {
            a.read("e.md")
                .is_some_and(|t| t.contains(&needle) && t.contains(&format!("local {i}")))
        });
        wait_for("converged", T, || a.read("e.md") == b.read("e.md"));
    }
}

#[test]
fn remote_delete_removes_folders_that_are_empty_after_it() {
    let (_s, a, b) = pair();
    a.write("x/y/c.md", "c\n");
    a.write("x/y/d.md", "d\n");
    a.write("k/keep.md", "keep\n");
    a.write("k/m/e.md", "e\n");
    a.once();
    b.once();
    assert!(b.path("x/y/c.md").exists());
    for p in ["x/y/c.md", "x/y/d.md", "k/m/e.md"] {
        std::fs::remove_file(a.path(p)).unwrap();
    }
    assert!(a.once_status(&[]).success());
    assert!(b.once_status(&[]).success());
    assert!(!b.path("x").exists(), "x must be gone");
    assert!(!b.path("k/m").exists(), "k/m must be gone");
    assert!(b.path("k/keep.md").exists());
}

#[test]
fn remote_rename_removes_folders_that_are_empty_after_it() {
    let (_s, a, b) = pair();
    a.write("x/y/c.md", "c\n");
    a.write("x/y/d.md", "d\n");
    a.write("k/keep.md", "keep\n");
    a.write("k/m/e.md", "e\n");
    a.once();
    b.once();
    assert!(b.path("x/y/c.md").exists());
    std::fs::create_dir_all(a.path("moved")).unwrap();
    std::fs::rename(a.path("x/y/c.md"), a.path("moved/c.md")).unwrap();
    std::fs::rename(a.path("x/y/d.md"), a.path("moved/d.md")).unwrap();
    std::fs::rename(a.path("k/m/e.md"), a.path("k/e.md")).unwrap();
    assert!(a.once_status(&[]).success());
    assert!(b.once_status(&[]).success());
    assert!(!b.path("x").exists(), "x must be gone");
    assert!(!b.path("k/m").exists(), "k/m must be gone");
    assert!(b.path("k/keep.md").exists());
    assert!(b.path("moved/c.md").exists());
    assert!(b.path("moved/d.md").exists());
    assert!(b.path("k/e.md").exists());
}

#[test]
fn history_and_restore() {
    let s = Server::start();
    let mut a = Dev::new(&s, "A");
    a.env.push(("OBSINK_COMPACT_AFTER".into(), "1".into()));
    let b = Dev::new(&s, "B");
    a.write("h.md", "version one\n");
    a.once();
    a.write("h.md", "version two\n");
    a.once();
    a.write("h.md", "version three\n");
    a.once();
    let out = a
        .cmd()
        .args(["history", a.path("h.md").to_str().unwrap()])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let text = String::from_utf8(out.stdout).unwrap();
    let versions: Vec<i64> = text
        .lines()
        .skip(1)
        .filter_map(|l| l.split_whitespace().next()?.parse().ok())
        .collect();
    assert!(versions.len() >= 2, "{text}");
    let first = versions[0].to_string();
    let st = a.quiet(&["restore", a.path("h.md").to_str().unwrap(), "--version", &first]);
    assert!(st.success());
    let restored = a.read("h.md").unwrap();
    assert!(
        restored == "version one\n" || restored == "version two\n",
        "{restored:?}"
    );
    b.once();
    assert_eq!(b.read("h.md").unwrap(), restored);
}

#[test]
fn restore_deleted_note() {
    let (_s, a, b) = pair();
    a.write("gone.md", "precious text\n");
    a.write("keep.md", "stays\n");
    a.once();
    b.once();
    assert_eq!(b.read("gone.md").as_deref(), Some("precious text\n"));
    std::fs::remove_file(a.path("gone.md")).unwrap();
    a.once();
    b.once();
    assert!(b.read("gone.md").is_none());
    let st = a.quiet(&["restore", a.path("gone.md").to_str().unwrap(), "--deleted"]);
    assert!(st.success());
    assert_eq!(a.read("gone.md").as_deref(), Some("precious text\n"));
    b.once();
    assert_eq!(b.read("gone.md").as_deref(), Some("precious text\n"));
}

#[test]
fn restore_deleted_blob() {
    let (_s, a, b) = pair();
    let png: Vec<u8> = (0..4_000u32).map(|i| (i * 11 % 251) as u8).collect();
    a.write("img/d.png", &png);
    a.write("keep.md", "stays\n");
    a.once();
    b.once();
    std::fs::remove_file(a.path("img/d.png")).unwrap();
    a.once();
    b.once();
    assert!(b.read_bytes("img/d.png").is_none());
    let st = a.quiet(&["restore", a.path("img/d.png").to_str().unwrap(), "--deleted"]);
    assert!(st.success());
    assert_eq!(a.read_bytes("img/d.png").as_deref(), Some(&png[..]));
    b.once();
    assert_eq!(b.read_bytes("img/d.png").as_deref(), Some(&png[..]));
}

fn blob_revs(a: &Dev, path: &str) -> Vec<i64> {
    let out = a
        .cmd()
        .args(["history", a.path(path).to_str().unwrap()])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .filter_map(|l| l.split_whitespace().next()?.parse().ok())
        .collect()
}

#[test]
fn history_lists_blob_versions() {
    let (_s, a, b) = pair();
    let v1: Vec<u8> = (0..3_000u32).map(|i| (i * 3 % 251) as u8).collect();
    let v2: Vec<u8> = (0..3_500u32).map(|i| (i * 5 % 251) as u8).collect();
    let v3: Vec<u8> = (0..4_000u32).map(|i| (i * 7 % 251) as u8).collect();
    a.write("img/h.png", &v1);
    a.once();
    a.write("img/h.png", &v2);
    a.once();
    a.write("img/h.png", &v3);
    a.once();
    let revs = blob_revs(&a, "img/h.png");
    assert!(revs.len() >= 2, "{revs:?}");
    let oldest = revs.iter().min().unwrap().to_string();
    let st = a.quiet(&["restore", a.path("img/h.png").to_str().unwrap(), "--version", &oldest]);
    assert!(st.success());
    assert_eq!(a.read_bytes("img/h.png").as_deref(), Some(&v1[..]));
    b.once();
    assert_eq!(b.read_bytes("img/h.png").as_deref(), Some(&v1[..]));
}

#[test]
fn ignore_file_and_junk_are_not_synced() {
    let (_s, a, b) = pair();
    a.write(".obsinkignore", "private/\n*.log\n");
    a.write("private/s.md", "secret\n");
    a.write("run.log", "log\n");
    a.write("swap.md.swp", "x");
    a.write(".git/config", "x");
    a.write("note.md", "hello\n");
    a.once();
    b.once();
    assert_eq!(b.files(), ["note.md"]);
}

fn rename_then_clash(old: &str, new: &str, ca: &str, cb: &str) -> (Server, Dev, Dev) {
    let (s, a, b) = pair();
    a.write(old, ca);
    a.once();
    b.once();
    std::fs::rename(a.path(old), a.path(new)).unwrap();
    b.write(new, cb);
    b.once();
    a.once();
    b.once();
    (s, a, b)
}

#[test]
fn adopting_an_uploaded_json_file_deletes_its_old_file_id() {
    let (_s, a, b) = rename_then_clash("old.json", "settings.json", "{\"a\": 1}\n", "{\"b\": 2}\n");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(d.files(), ["settings.json"], "{}", d.name);
        d.expect_json("settings.json", "{\"a\": 1, \"b\": 2}");
    }
}

#[test]
fn adopting_an_uploaded_identical_note_deletes_its_old_file_id() {
    let (_s, a, b) = rename_then_clash("old.md", "settings.md", "same\n", "same\n");
    for d in [&a, &b] {
        assert_eq!(d.files(), ["settings.md"], "{}", d.name);
        assert_eq!(d.read("settings.md").as_deref(), Some("same\n"));
    }
}

/// A TCP proxy to `port` that answers 500 to the first `GET /blob/` request on a connection, once.
fn blob_failing_proxy(port: u16) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let failed = std::sync::Arc::new(AtomicUsize::new(0));
    let f = failed.clone();
    let pport = failing_proxy(port, move |request| {
        request.starts_with(b"GET /blob/") && f.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst).is_ok()
    });
    (pport, failed)
}

/// A TCP proxy to `port` that answers 500 to a connection whose first request `fails` picks.
fn failing_proxy(port: u16, fails: impl Fn(&[u8]) -> bool + Send + Sync + 'static) -> u16 {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let pport = l.local_addr().unwrap().port();
    let fails = std::sync::Arc::new(fails);
    std::thread::spawn(move || {
        for c in l.incoming().flatten() {
            let fails = fails.clone();
            std::thread::spawn(move || {
                let mut c = c;
                let mut buf = vec![0u8; 65536];
                let n = c.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    return;
                }
                if fails(&buf[..n]) {
                    let _ = c.write_all(
                        b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                    );
                    return;
                }
                let Ok(mut up) = TcpStream::connect(("127.0.0.1", port)) else {
                    return;
                };
                let _ = up.write_all(&buf[..n]);
                let (mut c2, mut up2) = (c.try_clone().unwrap(), up.try_clone().unwrap());
                std::thread::spawn(move || {
                    let _ = std::io::copy(&mut up2, &mut c2);
                    let _ = c2.shutdown(std::net::Shutdown::Both);
                });
                let _ = std::io::copy(&mut c, &mut up);
                let _ = up.shutdown(std::net::Shutdown::Both);
            });
        }
    });
    pport
}

/// A device that reaches the server through the proxy on `port`.
fn dev_through(server: &Server, name: &str, port: u16) -> Dev {
    let device = Dev::unpaired(server, name);
    assert!(
        quiet_status(device.cmd().args([
            "pair",
            "--server",
            &format!("http://127.0.0.1:{port}"),
            "--code",
            &server.pairing_code(),
            "--name",
            name,
        ]))
        .success()
    );
    assert!(device.unlock_status().success());
    device
}

#[test]
fn an_attachment_that_was_not_uploaded_stays_as_a_copy_when_a_remote_version_arrives() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let down = std::sync::Arc::new(AtomicBool::new(false));
    let flag = down.clone();
    let port = failing_proxy(s.port, move |request| {
        (request.starts_with(b"PUT /blob/") || request.starts_with(b"HEAD /blob/")) && flag.load(Ordering::SeqCst)
    });
    let b = dev_through(&s, "B", port);
    a.write("p.png", "v1");
    a.once();
    b.once();
    down.store(true, Ordering::SeqCst);
    b.write("p.png", "v3 from B");
    b.once_status(&[]);
    // The unsent version goes back to the old content.
    b.write("p.png", "v1");
    a.write("p.png", "v2 from A");
    a.once();
    b.once_status(&[]);
    down.store(false, Ordering::SeqCst);
    b.once();
    b.expect_file("p.png", "v2 from A");
    b.expect_file("p (conflict B).png", "v1");
}

#[test]
fn a_conversion_that_was_not_uploaded_stays_as_a_copy_when_another_device_converts_the_file() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let down = std::sync::Arc::new(AtomicBool::new(false));
    let flag = down.clone();
    let port = failing_proxy(s.port, move |request| {
        (request.starts_with(b"PUT /blob/") || request.starts_with(b"HEAD /blob/")) && flag.load(Ordering::SeqCst)
    });
    let b = dev_through(&s, "B", port);
    a.write(SETTINGS, LIMIT_1_MIB);
    a.write("n.md", "small\n");
    a.once();
    b.once();
    down.store(true, Ordering::SeqCst);
    let big_b = big_note() + "from B\n";
    b.write("n.md", &big_b);
    b.once_status(&[]);
    let big_a = big_note() + "from A\n";
    a.write("n.md", &big_a);
    a.once();
    down.store(false, Ordering::SeqCst);
    b.once();
    a.once();
    for device in [&a, &b] {
        device.expect_file("n.md", &big_a);
        device.expect_file("n (conflict B).md", &big_b);
    }
}

#[test]
fn a_delete_of_an_attachment_that_was_never_uploaded_is_logged_and_indexed() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let s = Server::start();
    let down = std::sync::Arc::new(AtomicBool::new(false));
    let flag = down.clone();
    let port = failing_proxy(s.port, move |request| {
        (request.starts_with(b"PUT /blob/") || request.starts_with(b"HEAD /blob/")) && flag.load(Ordering::SeqCst)
    });
    let b = dev_through(&s, "B", port);
    b.write("keep.md", "stays");
    b.once();
    down.store(true, Ordering::SeqCst);
    b.write("p.png", "never uploaded");
    b.once_status(&[]);
    std::fs::remove_file(b.path("p.png")).unwrap();
    down.store(false, Ordering::SeqCst);
    b.once();
    let mut db = open_db(s.db_path());
    let deleted = "SELECT COUNT(*) AS value FROM files WHERE type = 'blob' AND deleted = 1";
    assert_eq!(int(&mut db, deleted), 1);
    let logged = "SELECT COUNT(*) AS value FROM audit WHERE kind = 'delete'";
    assert_eq!(int(&mut db, logged), 1);
}

#[test]
fn an_offline_rename_of_an_attachment_with_an_unsent_edit_is_a_rename() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let down = std::sync::Arc::new(AtomicBool::new(false));
    let flag = down.clone();
    let port = failing_proxy(s.port, move |request| {
        (request.starts_with(b"PUT /blob/") || request.starts_with(b"HEAD /blob/")) && flag.load(Ordering::SeqCst)
    });
    let b = dev_through(&s, "B", port);
    b.write("keep.md", "stays");
    b.write("p.png", "v1");
    b.once();
    down.store(true, Ordering::SeqCst);
    b.write("p.png", "v2 from B");
    b.once_status(&[]);
    std::fs::rename(b.path("p.png"), b.path("q.png")).unwrap();
    down.store(false, Ordering::SeqCst);
    b.once();
    a.once();
    assert_eq!(a.files(), ["keep.md", "q.png"]);
    a.expect_file("q.png", "v2 from B");
    let mut db = open_db(s.db_path());
    let blobs = "SELECT COUNT(*) AS value FROM files WHERE type = 'blob'";
    assert_eq!(int(&mut db, blobs), 1);
    let deletes = "SELECT COUNT(*) AS value FROM audit WHERE kind = 'delete'";
    assert_eq!(int(&mut db, deletes), 0);
}

#[test]
fn retries_failed_blob_download() {
    let s = Server::start();
    let mut a = Dev::new(&s, "A");
    let (pport, failed) = blob_failing_proxy(s.port);
    let b = Dev::unpaired(&s, "B");
    assert!(
        quiet_status(b.cmd().args([
            "pair",
            "--server",
            &format!("http://127.0.0.1:{pport}"),
            "--code",
            &s.pairing_code(),
            "--name",
            "B",
        ]))
        .success()
    );
    assert!(b.unlock_status().success());
    let mut b = b;
    a.start();
    b.start();
    let png: Vec<u8> = (0..5_000u32).map(|i| (i * 13 % 251) as u8).collect();
    a.write("img/retry.png", &png);
    wait_for("file on B after retry", Duration::from_secs(30), || {
        b.read_bytes("img/retry.png").as_deref() == Some(&png[..])
    });
    assert_eq!(failed.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(b.log_text().contains("blob download failed"));
}

fn blob_conflict() -> (Server, Dev, Dev) {
    let (s, a, b) = pair();
    a.write("pic.png", b"\x89PNG base");
    a.once();
    b.once();
    std::thread::sleep(std::time::Duration::from_millis(50));
    a.write("pic.png", b"\x89PNG from A");
    b.write("pic.png", b"\x89PNG from B");
    a.once();
    b.once();
    b.once();
    (s, a, b)
}

#[test]
fn blob_conflict_is_listed_and_resolvable() {
    let (_s, a, b) = blob_conflict();
    let list = conflicts_listing(&b);
    assert!(
        list.contains("pic.png") && list.contains("pic (conflict B).png"),
        "{list}"
    );
    assert_eq!(b.read_bytes("pic.png").as_deref(), Some(&b"\x89PNG from A"[..]));
    let (ok, out) = conflicts_on(&b, "keep-mine", "pic.png");
    assert!(ok, "{out}");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d), ["pic.png"], "{}", d.name);
        assert_eq!(d.read_bytes("pic.png").as_deref(), Some(&b"\x89PNG from B"[..]));
    }
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");

    let (_s, a, b) = blob_conflict();
    let (ok, out) = conflicts_on(&b, "keep-theirs", "pic (conflict B).png");
    assert!(ok, "{out}");
    a.once();
    b.once();
    for d in [&a, &b] {
        assert_eq!(visible(d), ["pic.png"], "{}", d.name);
        assert_eq!(d.read_bytes("pic.png").as_deref(), Some(&b"\x89PNG from A"[..]));
    }
    assert_eq!(conflicts_listing(&b).trim(), "no pending conflicts");
}

#[test]
fn invalid_json_warns_once_and_clears_when_valid() {
    let (_s, mut a, _b) = pair();
    a.write("bad.json", "{\"a\":1}");
    a.once();
    a.start();
    let warn = "file is not valid";
    let offset = a.log_text().len();
    a.write("bad.json", "{\"a\":");
    a.wait_log_after(warn, offset, Duration::from_secs(10));
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(a.count_log(warn), 1);
    assert!(a.log_text().contains("bad.json"));
    a.write("bad.json", "{\"a\":2}");
    std::thread::sleep(Duration::from_secs(2));
    a.write("bad.json", "{\"a\":");
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(a.count_log(warn), 2);
    a.stop();
}

#[test]
fn entry_with_an_unknown_type_is_skipped_and_reported_once() {
    let (server, a, b) = pair();
    a.write("good.md", "good");
    a.write("odd.canvas", "{}");
    a.once();
    open_db(server.db_path())
        .batch_execute("UPDATE files SET type = 'folder' WHERE type = 'canvas'")
        .unwrap();
    b.once();
    b.expect_file("good.md", "good");
    assert!(!b.exists("odd.canvas"));
    let out = b.cmd().args(["log", "--kind", "error"]).output().unwrap();
    let log = String::from_utf8_lossy(&out.stdout);
    assert_eq!(log.matches("unknown file type \"folder\"").count(), 1, "{log}");
}

#[test]
fn log_skips_and_reports_a_row_of_an_unknown_kind() {
    let (server, a, _b) = pair();
    a.write("good.md", "good");
    a.once();
    let mut db = open_db(server.db_path());
    db.batch_execute("INSERT INTO audit(time, device, kind) VALUES(strftime('%s','now'), 'dev', 'bogus')")
        .unwrap();
    let out = a.cmd().arg("log").output().unwrap();
    assert!(out.status.success());
    let log = String::from_utf8_lossy(&out.stdout);
    assert!(log.contains("  push  "), "{log}");
    assert!(!log.contains("bogus"), "{log}");
    let errors = int(&mut db, "SELECT COUNT(*) AS value FROM audit WHERE kind = 'error'");
    assert_eq!(errors, 1);
}

#[test]
fn a_pull_batch_of_one_syncs_three_files() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let mut b = Dev::new(&s, "B");
    b.env.push(("OBSINK_PULL_BATCH".into(), "1".into()));
    let names = ["one.md", "two.md", "three.md"];
    for name in names {
        a.write(name, name);
    }
    a.once();
    b.once();
    for name in names {
        assert_eq!(b.read(name).as_deref(), Some(name));
    }
}

const LIMIT_1_MIB: &str = "{\"largeFileLimitMiB\": 1}";

fn big_note() -> String {
    "a line of text\n".repeat(150_000)
}

fn live_files_of_type(server: &Server, ftype: &str) -> i64 {
    let query = format!("SELECT count(*) AS value FROM files WHERE type = '{ftype}' AND deleted = 0");
    int(&mut open_db(server.db_path()), &query)
}

#[test]
fn a_note_over_the_large_file_limit_is_a_blob() {
    let (s, mut a, mut b) = pair();
    a.write(".obsidian/obsink-settings.json", LIMIT_1_MIB);
    a.start();
    b.start();
    let note = big_note();
    a.write("big.md", &note);
    b.expect_file("big.md", &note);
    assert_eq!(live_files_of_type(&s, "blob"), 1);
    assert_eq!(live_files_of_type(&s, "note"), 0);
}

#[test]
fn a_limit_from_another_device_applies_to_new_notes() {
    let (s, mut a, mut b) = pair();
    a.start();
    b.start();
    a.write(".obsidian/obsink-settings.json", LIMIT_1_MIB);
    b.expect_json(".obsidian/obsink-settings.json", LIMIT_1_MIB);
    let note = big_note();
    b.write("big.md", &note);
    a.expect_file("big.md", &note);
    assert_eq!(live_files_of_type(&s, "blob"), 1);
}

const SETTINGS: &str = ".obsidian/obsink-settings.json";

/// The ID and the type of the only live file that is not a config file.
fn the_file(server: &Server) -> (String, String) {
    let query = "SELECT file || ' ' || type AS value FROM files WHERE type != 'config' AND deleted = 0";
    let rows = texts(&mut open_db(server.db_path()), query);
    rows.first().map(|row| split_row(row)).unwrap_or_default()
}

fn wait_type(server: &Server, ftype: &str) -> String {
    wait_for(&format!("a live {ftype}"), T, || the_file(server).1 == ftype);
    the_file(server).0
}

/// Two running devices with a limit of 1 MiB and one synced note.
fn pair_with_limit() -> (Server, Dev, Dev) {
    let (s, mut a, mut b) = pair();
    a.write(SETTINGS, LIMIT_1_MIB);
    a.start();
    b.start();
    b.expect_json(SETTINGS, LIMIT_1_MIB);
    a.write("n.md", "small\n");
    b.expect_file("n.md", "small\n");
    (s, a, b)
}

#[test]
fn an_edit_converts_a_note_to_a_blob_and_back() {
    let (s, a, b) = pair_with_limit();
    let id = wait_type(&s, "note");
    let note = big_note();
    a.write("n.md", &note);
    assert_eq!(wait_type(&s, "blob"), id);
    b.expect_file("n.md", &note);
    b.write("n.md", "small again\n");
    assert_eq!(wait_type(&s, "note"), id);
    a.expect_file("n.md", "small again\n");
    a.write("n.md", "small again\nand more\n");
    b.expect_file("n.md", "small again\nand more\n");
}

#[test]
fn a_converting_edit_keeps_an_attachment_version_that_waits() {
    let (s, a, b) = pair();
    a.write(SETTINGS, LIMIT_1_MIB);
    a.write("n.md", big_note());
    a.once();
    b.once();
    let blobs = s.data.path().join("blobs");
    let before: Vec<_> = std::fs::read_dir(&blobs).unwrap().map(|e| e.unwrap().path()).collect();
    let newer = big_note() + "from A\n";
    a.write("n.md", &newer);
    a.once();
    let added = std::fs::read_dir(&blobs)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|path| !before.contains(path))
        .unwrap();
    let hidden = s.data.path().join("hidden");
    std::fs::rename(&added, &hidden).unwrap();
    b.once_status(&[]);
    b.write("n.md", "small on B\n");
    b.once_status(&[]);
    std::fs::rename(&hidden, &added).unwrap();
    b.once();
    a.once();
    for device in [&a, &b] {
        device.expect_file("n.md", &newer);
        device.expect_file("n (conflict B).md", "small on B\n");
    }
}

#[test]
fn an_unedited_file_keeps_its_type() {
    let (s, mut a, mut b) = pair();
    a.start();
    b.start();
    let note = big_note();
    a.write("n.md", &note);
    b.expect_file("n.md", &note);
    a.write(SETTINGS, LIMIT_1_MIB);
    b.expect_json(SETTINGS, LIMIT_1_MIB);
    a.stop();
    a.once();
    assert_eq!(the_file(&s).1, "note");
}

#[test]
fn unsent_edits_of_a_converted_file_become_a_conflict_copy() {
    let (s, a, mut b) = pair_with_limit();
    b.stop();
    b.write("n.md", "edit on B\n");
    let note = big_note();
    a.write("n.md", &note);
    wait_type(&s, "blob");
    b.start();
    b.expect_file("n.md", &note);
    let copy = b
        .files()
        .into_iter()
        .find(|f| f.contains("conflict"))
        .expect("conflict copy");
    assert_eq!(b.read(&copy).as_deref(), Some("edit on B\n"));
}

#[test]
fn history_keeps_the_versions_from_before_a_conversion() {
    let (s, a, _b) = pair_with_limit();
    a.write("n.md", big_note());
    wait_type(&s, "blob");
    a.write("n.md", "small again\n");
    wait_type(&s, "note");
    let out = a.cmd().arg("history").arg(a.path("n.md")).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("rev"), "{text}");
    assert!(text.lines().count() >= 3, "{text}");
}

#[test]
fn shared_plugin_list_collision_keeps_both_lists() {
    const LIST: &str = ".obsidian/obsink-plugins.json";
    let (_s, a, b) = rename_then_clash(".obsidian/old.json", LIST, "[\"foo\"]\n", "[\"bar\"]\n");
    a.once();
    b.once();
    for device in [&a, &b] {
        assert_eq!(device.files(), [LIST], "{}", device.name);
        expect_ids(device, LIST, &["bar", "foo"]);
    }
}

/// The shared list is a set, so each device keeps its own order.
fn expect_ids(device: &Dev, path: &str, ids: &[&str]) {
    wait_for(&format!("{ids:?} in {path} on {}", device.name), T, || {
        let mut found: Vec<String> = serde_json::from_str(&device.read(path).unwrap_or_default()).unwrap_or_default();
        found.sort();
        found == ids
    });
}

/// Splits "<file ID> <type>".
fn split_row(row: &str) -> (String, String) {
    let (file, ftype) = row.split_once(' ').unwrap();
    (file.into(), ftype.into())
}

/// The IDs and the types of the live files.
fn live_files(server: &Server) -> Vec<(String, String)> {
    let query = "SELECT file || ' ' || type AS value FROM files WHERE deleted = 0 ORDER BY file";
    let rows = texts(&mut open_db(server.db_path()), query);
    rows.iter().map(|row| split_row(row)).collect()
}

const OWN_SETTINGS: &str = "config/obsink-settings.json";
const OWN_APP: &str = "config/app.json";

#[test]
fn the_folder_with_the_settings_file_syncs_as_config() {
    let (s, a, b) = pair();
    a.write(OWN_SETTINGS, "{}");
    a.write(OWN_APP, "{\"a\": 1}\n");
    a.once();
    assert_eq!(live_files_of_type(&s, "config"), 2);
    b.once();
    b.expect_json(OWN_APP, "{\"a\": 1}");
    b.write(OWN_APP, "{\"a\": 2}\n");
    b.once();
    a.once();
    a.expect_json(OWN_APP, "{\"a\": 2}");
    assert_eq!(live_files_of_type(&s, "config"), 2);
}

#[test]
fn a_data_file_in_a_found_config_folder_converts_on_its_next_edit() {
    let (s, a, _b) = pair();
    a.write(OWN_APP, "{\"a\": 1}\n");
    a.once();
    let before = live_files(&s);
    assert_eq!(before[0].1, "data");
    a.write(OWN_SETTINGS, "{}");
    a.write(OWN_APP, "{\"a\": 2}\n");
    a.once();
    assert!(live_files(&s).contains(&(before[0].0.clone(), "config".to_string())));
}

#[test]
fn a_settings_file_of_a_user_does_not_move_the_config_folder() {
    let (s, a, b) = pair();
    a.write(OWN_SETTINGS, "{}");
    a.write(OWN_APP, "{\"a\": 1}\n");
    a.once();
    a.write("Archive/obsink-settings.json", "{}");
    a.write(OWN_APP, "{\"a\": 2}\n");
    a.once();
    b.once();
    b.write(OWN_APP, "{\"a\": 3}\n");
    b.once();
    assert_eq!(live_files_of_type(&s, "config"), 2);
    assert_eq!(live_files_of_type(&s, "data"), 1);
}

/// A has synced `path`. B then joins with its own file at that path.
fn join_with(path: &str, server: &str, local: &str) -> (Server, Dev, Dev) {
    let (s, a, b) = pair();
    a.write(path, server);
    a.once();
    b.write(path, local);
    b.once();
    a.once();
    (s, a, b)
}

#[test]
fn a_joining_device_keeps_the_server_note_and_copies_its_own() {
    for (path, copy, server, local) in [
        ("n.md", "n (conflict B).md", "server\n", "local\n"),
        ("d.json", "d (conflict B).json", "{\"a\": 1}\n", "{\"a\": 2}\n"),
    ] {
        let (_s, a, b) = join_with(path, server, local);
        for d in [&a, &b] {
            for (file, want) in [(path, server), (copy, local)] {
                let found = d.read(file).unwrap_or_default();
                assert!(found == want || json_eq(&found, want), "{} {file}: {found:?}", d.name);
            }
        }
    }
}

#[test]
fn a_joining_device_merges_the_shared_plugin_list() {
    const LIST: &str = ".obsidian/obsink-plugins.json";
    let (_s, a, b) = join_with(LIST, "[\"foo\"]\n", "[\"bar\"]\n");
    for d in [&a, &b] {
        assert_eq!(d.files(), [LIST], "{}", d.name);
        expect_ids(d, LIST, &["bar", "foo"]);
    }
}

#[test]
fn a_joining_device_with_the_same_note_makes_no_conflict_copy() {
    let (_s, a, b) = join_with("n.md", "same\n", "same\n");
    for d in [&a, &b] {
        assert_eq!(d.files(), ["n.md"], "{}", d.name);
    }
}

#[test]
fn a_broken_plugin_list_on_join_is_reported() {
    const LIST: &str = ".obsidian/obsink-plugins.json";
    let (_s, a, b) = pair();
    a.write(LIST, "[\"x\"]");
    a.once();
    b.write(LIST, "[broken");
    let out = b.once_cmd(&[]).output().unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("file is not valid"));
    assert_eq!(b.read(LIST).as_deref(), Some("[broken"));
}

#[test]
fn a_failed_pull_of_a_new_allowlist_waits_before_the_next_try() {
    let (_s, a, mut b) = pair();
    a.write("n.md", "one\n");
    a.once();
    b.start();
    b.wait_contains("n.md", "one");
    let mut db = open_db(find_file(b.cfg.path(), "state.db").unwrap());
    let id = texts(&mut db, "SELECT file AS value FROM files WHERE path = 'n.md'").remove(0);
    db.batch_execute(&format!(
        "CREATE TRIGGER boom BEFORE INSERT ON docs WHEN NEW.doc='{id}' BEGIN SELECT RAISE(ABORT,'boom'); END;"
    ))
    .unwrap();
    b.write(
        ".obsidian/obsink-settings.json",
        r#"{"allowlist": [".obsidian/**", "**/*.md", "**/*.zip"]}"#,
    );
    b.wait_log("boom", Duration::from_secs(10));
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(b.count_log("WARN"), 1, "{}", b.log_text());
}

fn find_file(dir: &std::path::Path, name: &str) -> Option<std::path::PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let path = entry.path();
        if path.is_dir() {
            find_file(&path, name)
        } else {
            (entry.file_name() == name).then_some(path)
        }
    })
}

fn assert_once_exits(dev: &Dev) {
    let mut child = dev.once_cmd(&[]).stderr(std::process::Stdio::null()).spawn().unwrap();
    let start = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > T {
            let _ = child.kill();
            panic!("{}: sync --once did not exit", dev.name);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(child.wait().unwrap().success());
}

fn dirty_doc_count(dev: &Dev) -> i64 {
    let mut db = open_db(find_file(dev.cfg.path(), "state.db").unwrap());
    int(&mut db, "SELECT count(*) AS value FROM docs WHERE dirty")
}

#[test]
fn once_exits_when_a_deleted_note_has_unsent_edits_from_before() {
    let (_s, a, _b) = pair();
    a.write("keep.md", "keep\n");
    a.write("n.md", "one\n");
    a.once();
    std::fs::remove_file(a.path("n.md")).unwrap();
    a.once();
    open_db(find_file(a.cfg.path(), "state.db").unwrap())
        .batch_execute("UPDATE docs SET dirty = 1 WHERE doc IN (SELECT file FROM files WHERE deleted)")
        .unwrap();
    assert_once_exits(&a);
    assert_eq!(dirty_doc_count(&a), 0);
}

#[test]
fn a_remote_rename_keeps_a_local_file_at_the_target() {
    let (_s, a, b) = pair();
    a.write("x.md", "content of x\n");
    a.once();
    b.once();
    std::fs::rename(a.path("x.md"), a.path("y.md")).unwrap();
    a.once();
    b.write("y.md", "B's own new note\n");
    b.once();
    a.once();
    for device in [&a, &b] {
        device.expect_file("y.md", "content of x\n");
        device.expect_file("y (conflict B).md", "B's own new note\n");
        assert!(!device.exists("x.md"));
    }
}

#[test]
fn a_conflict_copy_does_not_replace_a_file_that_is_not_synced() {
    let (_s, a, b) = pair();
    a.write("x.md", "content of x\n");
    a.once();
    b.once();
    std::fs::rename(a.path("x.md"), a.path("y.md")).unwrap();
    a.once();
    b.write(".obsinkignore", "y (conflict B).md\n");
    b.write("y (conflict B).md", "an older copy\n");
    b.write("y.md", "B's own new note\n");
    b.once();
    b.expect_file("y.md", "content of x\n");
    b.expect_file("y (conflict B).md", "an older copy\n");
    b.expect_file("y (conflict B 2).md", "B's own new note\n");
}

/// The plugin cannot tell long numbers apart, so neither client compares such files by their values.
#[test]
fn a_remote_rename_compares_a_file_with_a_long_number_by_bytes() {
    let (_s, a, b) = pair();
    a.write("x.json", "{\n  \"id\": 12345678901234567\n}");
    a.once();
    b.once();
    std::fs::rename(a.path("x.json"), a.path("y.json")).unwrap();
    a.once();
    b.write("y.json", "{\"id\": 12345678901234567}");
    b.once();
    b.expect_file("y (conflict B).json", "{\"id\": 12345678901234567}");
}

#[test]
fn a_remote_rename_does_not_merge_a_file_with_a_byte_order_mark() {
    let (_s, a, b) = pair();
    a.write("x.yaml", "a: 1\n");
    a.once();
    b.once();
    std::fs::rename(a.path("x.yaml"), a.path("y.yaml")).unwrap();
    a.once();
    b.write("y.yaml", "\u{feff}b: 2\n");
    b.once();
    b.expect_file("y.yaml", "a: 1\n");
    b.expect_file("y (conflict B).yaml", "\u{feff}b: 2\n");
}

#[test]
fn a_failed_remote_rename_is_tried_again() {
    let (_s, a, b) = pair();
    a.write("x.md", "content of x\n");
    a.once();
    b.once();
    std::fs::rename(a.path("x.md"), a.path("y.md")).unwrap();
    a.once();
    std::fs::create_dir(b.path("y.md")).unwrap();
    b.once();
    b.expect_file("x.md", "content of x\n");
    std::fs::remove_dir(b.path("y.md")).unwrap();
    b.once();
    b.expect_file("y.md", "content of x\n");
    assert!(!b.exists("x.md"));
}

#[test]
fn a_rename_keeps_an_attachment_edit_from_another_device() {
    let (_s, a, b) = pair();
    a.write("p.png", "v1");
    a.once();
    b.once();
    a.write("p.png", "v2 edited on A");
    a.once();
    std::fs::rename(b.path("p.png"), b.path("q.png")).unwrap();
    b.once();
    a.once();
    for device in [&a, &b] {
        assert_eq!(device.files(), ["q.png"]);
        device.expect_file("q.png", "v2 edited on A");
    }
}

#[test]
fn an_attachment_edit_keeps_a_remote_version_that_waits() {
    let (s, a, b) = pair();
    a.write("p.png", "v1");
    a.once();
    b.once();
    let blobs = s.data.path().join("blobs");
    let before: Vec<_> = std::fs::read_dir(&blobs).unwrap().map(|e| e.unwrap().path()).collect();
    a.write("p.png", "v2 from A");
    a.once();
    let added = std::fs::read_dir(&blobs)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|path| !before.contains(path))
        .unwrap();
    let hidden = s.data.path().join("hidden");
    std::fs::rename(&added, &hidden).unwrap();
    // The download fails, then the file changes while the new version waits.
    b.once_status(&[]);
    b.write("p.png", "v3 from B");
    b.once_status(&[]);
    std::fs::rename(&hidden, &added).unwrap();
    b.once();
    a.once();
    for device in [&a, &b] {
        device.expect_file("p.png", "v2 from A");
        device.expect_file("p (conflict B).png", "v3 from B");
    }
}

#[test]
fn the_same_new_content_on_both_sides_makes_no_copy() {
    let (_s, a, b) = pair();
    a.write("p.png", "v1");
    a.once();
    b.once();
    std::thread::sleep(Duration::from_millis(50));
    a.write("p.png", "v2 on both");
    b.write("p.png", "v2 on both");
    a.once();
    b.once();
    assert_eq!(b.files(), ["p.png"]);
    b.expect_file("p.png", "v2 on both");
}

#[test]
fn a_locally_edited_attachment_stays_in_place_while_the_download_fails() {
    let (s, a, b) = pair();
    a.write("p.png", "v1");
    a.once();
    b.once();
    let blobs = s.data.path().join("blobs");
    let before: Vec<_> = std::fs::read_dir(&blobs).unwrap().map(|e| e.unwrap().path()).collect();
    a.write("p.png", "v2 from A");
    a.once();
    let added = std::fs::read_dir(&blobs)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|path| !before.contains(path))
        .unwrap();
    std::fs::rename(&added, s.data.path().join("hidden")).unwrap();
    b.write("p.png", "v3 from B");
    b.once_status(&[]);
    assert_eq!(b.files(), ["p.png"]);
    b.expect_file("p.png", "v3 from B");
}

#[cfg(unix)]
fn set_writable(dir: &std::path::Path, on: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mode = if on { 0o755 } else { 0o555 };
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[test]
fn a_disk_edit_keeps_a_remote_change_that_is_not_written_yet() {
    let (_s, a, b) = pair();
    a.write("d/n.md", "one\ntwo\nthree\n");
    a.once();
    b.once();
    a.write("d/n.md", "one REMOTE\ntwo\nthree\n");
    a.once();
    // The write of the remote text fails, so only the doc of B has it.
    set_writable(&b.path("d"), false);
    b.once_status(&[]);
    set_writable(&b.path("d"), true);
    b.expect_file("d/n.md", "one\ntwo\nthree\n");
    b.write("d/n.md", "one\ntwo\nthree LOCAL\n");
    b.once();
    a.once();
    for device in [&a, &b] {
        device.expect_file("d/n.md", "one REMOTE\ntwo\nthree LOCAL\n");
    }
}

#[test]
fn a_waiting_attachment_without_a_local_hash_ends_in_a_conflict_copy() {
    let (s, a, b) = pair();
    a.write("p.png", "v1");
    a.once();
    b.once();
    let blobs = s.data.path().join("blobs");
    let before: Vec<_> = std::fs::read_dir(&blobs).unwrap().map(|e| e.unwrap().path()).collect();
    a.write("p.png", "v2 from A");
    a.once();
    let added = std::fs::read_dir(&blobs)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|path| !before.contains(path))
        .unwrap();
    let hidden = s.data.path().join("hidden");
    std::fs::rename(&added, &hidden).unwrap();
    b.once_status(&[]);
    open_db(find_file(b.cfg.path(), "state.db").unwrap())
        .batch_execute("UPDATE files SET last_hash = NULL WHERE synced_blob IS NOT NULL")
        .unwrap();
    std::thread::sleep(Duration::from_millis(1100));
    b.write("p.png", "v3 from B");
    std::fs::rename(&hidden, &added).unwrap();
    b.once();
    b.expect_file("p.png", "v2 from A");
    b.expect_file("p (conflict B).png", "v3 from B");
}

#[test]
fn a_note_in_a_frame_over_16_mib_reaches_the_other_device() {
    let (_s, a, b) = pair();
    a.write(".obsidian/obsink-settings.json", "{\"largeFileLimitMiB\": 32}");
    let note = "a line of text\n".repeat(900_000);
    a.write("big.md", &note);
    a.once();
    let mut pull = b
        .once_cmd(&[])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let start = Instant::now();
    while pull.try_wait().unwrap().is_none() && start.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = pull.kill();
    let _ = pull.wait();
    assert!(
        b.read("big.md").as_deref() == Some(note.as_str()),
        "B did not get big.md"
    );
}

#[cfg(unix)]
#[test]
fn a_failed_send_waits_for_the_next_connection() {
    let (mut s, mut a, b) = pair();
    a.start();
    let blobs = s.data.path().join("blobs");
    set_writable(&blobs, false);
    a.write("p.png", "not sent yet");
    a.wait_log("blob upload deferred", T);
    set_writable(&blobs, true);
    std::thread::sleep(Duration::from_secs(8));
    assert_eq!(
        std::fs::read_dir(&blobs).unwrap().count(),
        0,
        "sent without a new connection"
    );
    s.stop();
    s.restart();
    wait_for("the upload", T, || std::fs::read_dir(&blobs).unwrap().count() == 1);
    wait_for("p.png on B", T, || {
        b.once();
        b.read("p.png").as_deref() == Some("not sent yet")
    });
    a.stop();
}

#[cfg(unix)]
#[test]
fn once_exits_when_a_send_fails() {
    let (s, a, b) = pair();
    a.once();
    let blobs = s.data.path().join("blobs");
    set_writable(&blobs, false);
    a.write("p.png", "not sent yet");
    let mut run = a
        .once_cmd(&[])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_for("the exit", T, || run.try_wait().unwrap().is_some());
    let status = run.try_wait().unwrap();
    let _ = run.kill();
    let _ = run.wait();
    set_writable(&blobs, true);
    assert!(status.is_some_and(|status| !status.success()), "{status:?}");
    a.once();
    b.once();
    b.expect_file("p.png", "not sent yet");
}
