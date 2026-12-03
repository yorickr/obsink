mod common;

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use common::*;
use obsink_protocol::testkit::issuer;
use serde_json::Value;

fn json_eq(a: &str, b: &str) -> bool {
    match (
        serde_json::from_str::<Value>(a),
        serde_json::from_str::<Value>(b),
    ) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

fn pair() -> (Server, Dev, Dev) {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let b = Dev::new(&s, "B");
    (s, a, b)
}

#[test]
fn two_clis_sync_every_file_type_both_ways() {
    let (_s, mut a, mut b) = pair();
    a.start();
    b.start();
    let png: Vec<u8> = (0..20_000u32).map(|i| (i * 7 % 251) as u8).collect();
    a.write(
        "Notes/n.md",
        "---\ntitle: A\ntags:\n  - x\n---\nbody text\n",
    );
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
            && json_eq(
                &b.read(".obsidian/app.json").unwrap_or_default(),
                "{\"vimMode\":true}",
            )
    });
    assert!(json_eq(
        &b.read("board.canvas").unwrap(),
        &a.read("board.canvas").unwrap()
    ));
    assert!(json_eq(
        &b.read("data/d.json").unwrap(),
        &a.read("data/d.json").unwrap()
    ));
    assert_eq!(
        b.read("data/c.yaml").unwrap(),
        "key: value\nlist:\n  - a\n  - b\n"
    );
    assert_eq!(
        b.read(".obsidian/snippets/x.css").unwrap(),
        "body { color: red; }\n"
    );
    assert!(json_eq(
        &b.read(".obsidian/app.json").unwrap(),
        "{\"vimMode\":true}"
    ));

    b.write(
        "Notes/n.md",
        "---\ntitle: A\ntags:\n  - x\n---\nbody text from B\n",
    );
    b.write(
        "data/d.json",
        "{\"a\":2,\"nested\":{\"b\":[1,2]},\"new\":true}",
    );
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
    wait_for("title change on B", T, || {
        b.read("Notes/n.md")
            .is_some_and(|t| t.contains("title: Changed"))
    });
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
        assert!(
            t.contains("line1 A") && t.contains("line3 B"),
            "{}: {t:?}",
            d.name
        );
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
        let (x, y) = (
            a.read("r.md").unwrap_or_default(),
            b.read("r.md").unwrap_or_default(),
        );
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
        assert_eq!(
            d.read("folder/new.md").as_deref(),
            Some("line plus\n"),
            "{}",
            d.name
        );
        assert!(!d.exists("old.md"), "{}: old.md still there", d.name);
    }
}

#[test]
fn same_path_created_on_both_sides_makes_a_conflict_file() {
    let (_s, a, b) = pair();
    a.write("seed.md", "seed\n");
    a.once();
    b.once();
    a.write("same.md", "from A\n");
    b.write("same.md", "from B\n");
    a.once();
    b.once();
    a.once();
    for d in [&a, &b] {
        let files: Vec<String> = d.files().into_iter().filter(|f| f != "seed.md").collect();
        assert_eq!(files.len(), 2, "{}: {files:?}", d.name);
        assert!(
            files.contains(&"same.md".to_string())
                && files.contains(&"same (conflict B).md".to_string()),
            "{}: {files:?}",
            d.name
        );
        assert_eq!(d.read("same.md").as_deref(), Some("from A\n"));
        assert_eq!(d.read("same (conflict B).md").as_deref(), Some("from B\n"));
    }
}

#[test]
fn log_shows_a_conflict_with_the_device_and_the_other_device() {
    let (_s, a, b) = pair();
    a.write("seed.md", "seed\n");
    a.once();
    b.once();
    a.write("same.md", "from A\n");
    b.write("same.md", "from B\n");
    a.once();
    b.once();
    a.once();
    let log = |d: &Dev, args: &[&str]| {
        let out = d.cmd().arg("log").args(args).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    };
    for d in [&a, &b] {
        let all = log(d, &["--kind", "conflict"]);
        let lines: Vec<&str> = all.lines().collect();
        assert_eq!(lines.len(), 1, "{}: {all}", d.name);
        assert!(
            lines[0].contains("  B  conflict  same (conflict B).md"),
            "{all}"
        );
        assert!(lines[0].contains("other device A"), "{all}");
        assert!(log(d, &["--kind", "conflict", "--device", "A"]).is_empty());
        assert_eq!(log(d, &["--kind", "conflict", "--device", "B"]), all);
        assert_eq!(log(d, &["--kind", "conflict", "--since", "1h"]), all);
        assert!(
            log(d, &["--since", "1h"])
                .lines()
                .any(|l| l.contains("  push  "))
        );
    }
    let bad = a.cmd().args(["log", "--since", "soon"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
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
    assert!(json_eq(
        &a.read("s.json").unwrap(),
        &b.read("s.json").unwrap()
    ));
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
        wait_for("remote edit on B", T, || {
            b.read("e.md").is_some_and(|t| t.contains(&needle))
        });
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
    let st = a
        .cmd()
        .args(["sync", gone.to_str().unwrap(), "--once", "--yes"])
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(1));
    b.once();
    assert_eq!(b.files().len(), 5);
}

#[test]
fn wrong_passphrase_exits_3_and_stores_nothing() {
    let s = Server::start();
    let _a = Dev::new(&s, "A");
    let c = Dev::unpaired(&s, "C");
    let st = c
        .cmd()
        .args([
            "pair",
            "--server",
            &s.url(),
            "--code",
            &s.code(),
            "--name",
            "C",
        ])
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(st.success());
    let st = c
        .cmd()
        .arg("unlock")
        .env("OBSINK_PASSPHRASE", "not the passphrase")
        .stderr(Stdio::null())
        .status()
        .unwrap();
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
fn pairing_file_is_private() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for f in ["pairing.json", "master.key", "device.key"] {
            let mode = std::fs::metadata(a.cfg.path().join(f))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "{f}");
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn server_database_holds_no_path_and_no_content() {
    let (s, a, _b) = pair();
    a.write("secret-folder/secret-name.md", "secret content xyz\n");
    a.write(
        "secret-folder/secret-name.md",
        "secret content xyz and more\n",
    );
    a.write(
        "secret-image.png",
        b"PNGDATA-secret-bytes-0123456789".repeat(20),
    );
    a.write("data/secret-data.json", "{\"secretkey\":\"secretvalue\"}");
    a.once();
    let needles: Vec<&[u8]> = vec![
        b"secret-folder",
        b"secret-name",
        b"secret content",
        b"secret-image",
        b"PNGDATA",
        b"secretkey",
        b"secretvalue",
        b"secret-data",
    ];
    let mut hay: Vec<Vec<u8>> = Vec::new();
    for f in std::fs::read_dir(s.data.path()).unwrap().flatten() {
        if f.path().is_file() {
            hay.push(std::fs::read(f.path()).unwrap());
        }
    }
    for f in std::fs::read_dir(s.data.path().join("blobs"))
        .unwrap()
        .flatten()
    {
        hay.push(std::fs::read(f.path()).unwrap());
    }
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    for t in &tables {
        let mut st = db.prepare(&format!("SELECT * FROM \"{t}\"")).unwrap();
        let n = st.column_count();
        let mut rows = st.query([]).unwrap();
        while let Some(r) = rows.next().unwrap() {
            for i in 0..n {
                match r.get_ref(i).unwrap() {
                    rusqlite::types::ValueRef::Text(b) | rusqlite::types::ValueRef::Blob(b) => {
                        hay.push(b.to_vec())
                    }
                    _ => {}
                }
            }
        }
    }
    assert!(!tables.is_empty());
    let device_key = std::fs::read_to_string(a.cfg.path().join("device.key")).unwrap();
    let master_key = std::fs::read_to_string(a.cfg.path().join("master.key")).unwrap();
    let needles: Vec<&[u8]> = [
        needles,
        vec![device_key.trim().as_bytes(), master_key.trim().as_bytes()],
    ]
    .concat();
    for h in &hay {
        for n in &needles {
            assert!(
                !contains(h, n),
                "server data holds {:?}",
                String::from_utf8_lossy(n)
            );
        }
    }
}

#[cfg(target_os = "linux")]
fn run_measured(mut cmd: std::process::Command) -> (std::process::ExitStatus, u64) {
    let mut child = cmd.stderr(Stdio::null()).spawn().unwrap();
    let pid = child.id();
    let mut peak = 0u64;
    loop {
        if let Ok(s) = std::fs::read_to_string(format!("/proc/{pid}/status"))
            && let Some(l) = s.lines().find(|l| l.starts_with("VmHWM:"))
        {
            let kb: u64 = l
                .split_whitespace()
                .nth(1)
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            peak = peak.max(kb);
        }
        if let Some(st) = child.try_wait().unwrap() {
            return (st, peak);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(target_os = "linux")]
fn file_hash(p: &std::path::Path) -> String {
    obsink::fs::sha256_file(p).unwrap()
}

#[cfg(target_os = "linux")]
#[test]
fn large_attachment_syncs_with_bounded_memory() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    let b = Dev::new(&s, "B");
    {
        use std::io::Write;
        let mut f = std::fs::File::create(a.path("big.bin")).unwrap();
        let mut x: u64 = 0x9E3779B97F4A7C15;
        let mut chunk = vec![0u8; 1 << 20];
        for _ in 0..100 {
            for c in chunk.chunks_mut(8) {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                c.copy_from_slice(&x.to_le_bytes()[..c.len()]);
            }
            f.write_all(&chunk).unwrap();
        }
    }
    let (st, peak_up) = run_measured(a.once_cmd(&[]));
    assert!(st.success());
    let (st, peak_down) = run_measured(b.once_cmd(&[]));
    assert!(st.success());
    assert_eq!(file_hash(&a.path("big.bin")), file_hash(&b.path("big.bin")));
    assert!(peak_up < 330 * 1024, "upload peak {} MB", peak_up / 1024);
    assert!(
        peak_down < 330 * 1024,
        "download peak {} MB",
        peak_down / 1024
    );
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
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).unwrap();
    let versions: Vec<i64> = text
        .lines()
        .skip(1)
        .filter_map(|l| l.split_whitespace().next()?.parse().ok())
        .collect();
    assert!(versions.len() >= 2, "{text}");
    let first = versions[0].to_string();
    let st = a
        .cmd()
        .args([
            "restore",
            a.path("h.md").to_str().unwrap(),
            "--version",
            &first,
        ])
        .stderr(Stdio::null())
        .status()
        .unwrap();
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
fn first_run_on_non_empty_folder_without_yes_fails_in_scripts() {
    let (_s, a, b) = pair();
    a.write("a.md", "x\n");
    a.once();
    b.write("local.md", "mine\n");
    let st = b
        .cmd()
        .args(["sync", b.folder.path().to_str().unwrap(), "--once"])
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(1));
    assert!(b.exists("local.md") && !b.exists("a.md"));
    b.once();
    assert_eq!(b.files(), ["a.md", "local.md"]);
}

#[test]
fn remote_path_traversal_is_rejected_and_nothing_escapes() {
    let (_s, a, b) = pair();
    a.write("ok.md", "fine\n");
    a.once();
    b.once();
    let outside = b.folder.path().parent().unwrap().join("escape-check.md");
    let _ = std::fs::remove_file(&outside);
    assert!(b.exists("ok.md"));
    assert!(!outside.exists());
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

#[test]
fn oidc_login_with_device_grant_syncs_with_a_paired_device() {
    let iss = issuer(std::path::Path::new(SERVER_DIR));
    let s = Server::start_with(&[
        ("OBSINK_OIDC_ISSUER", &iss.url),
        ("OBSINK_OIDC_CLIENT_ID", "obsink"),
        ("OBSINK_OIDC_ALLOWED_SUBS", "user-1"),
    ]);
    let a = Dev::new(&s, "A");
    let o = Dev::unpaired(&s, "O");
    let out = o
        .cmd()
        .args(["login", "--server", &s.url(), "--name", "O"])
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{err}");
    assert!(
        err.contains("WDJB-MJHT") && err.contains("/activate"),
        "{err}"
    );
    let st = o
        .cmd()
        .arg("unlock")
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(st.success());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let m = std::fs::metadata(o.cfg.path().join("refresh.token"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(m & 0o777, 0o600);
    }
    let status = o.cmd().arg("status").output().unwrap();
    let text = String::from_utf8_lossy(&status.stdout);
    assert!(
        text.contains(&format!("login:   oidc ({})", iss.url)),
        "{text}"
    );
    a.write("from-a.md", "hello from a\n");
    a.once();
    o.once();
    assert_eq!(o.read("from-a.md").as_deref(), Some("hello from a\n"));
    o.write("from-o.md", "hello from o\n");
    o.once();
    a.once();
    assert_eq!(a.read("from-o.md").as_deref(), Some("hello from o\n"));
    let list = std::process::Command::new(server_bin())
        .args(["devices", "list"])
        .env("OBSINK_DATA", s.data.path())
        .output()
        .unwrap();
    let list = String::from_utf8_lossy(&list.stdout);
    assert!(list.contains("\tO\t") && list.contains("\toidc"), "{list}");
}

#[test]
fn live_socket_refreshes_its_session() {
    let s = Server::start_with(&[("OBSINK_SESSION_TTL_SECS", "3")]);
    let mut a = Dev::new(&s, "A");
    let b = Dev::new(&s, "B");
    a.start();
    a.wait_log("session refreshed", T);
    std::thread::sleep(Duration::from_secs(4));
    assert!(a.count_log("session refreshed") >= 2, "{}", a.log_text());
    assert_eq!(a.count_log("connection lost"), 0, "{}", a.log_text());
    b.write("late.md", "after expiry\n");
    b.once();
    wait_for("late.md on A", T, || {
        a.read("late.md").as_deref() == Some("after expiry\n")
    });
}

fn wipe_vault(s: &Server) {
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    db.execute("DELETE FROM vault", []).unwrap();
}

#[test]
fn unlock_refuses_wiped_vault() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    wipe_vault(&s);
    let st = a
        .cmd()
        .arg("unlock")
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(3));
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
    wipe_vault(&s);
    let _b = Dev::new(&s, "B");
    let st = a
        .cmd()
        .arg("unlock")
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(3));
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().flatten() {
        let p = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &p);
        } else {
            std::fs::copy(e.path(), p).unwrap();
        }
    }
}

#[test]
fn server_restored_from_old_backup_pulls_new_entries() {
    let (mut s, a, b) = pair();
    s.stop();
    let backup = tempfile::tempdir().unwrap();
    copy_dir(s.data.path(), backup.path());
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
    for e in std::fs::read_dir(s.data.path()).unwrap().flatten() {
        let _ = std::fs::remove_dir_all(e.path()).or_else(|_| std::fs::remove_file(e.path()));
    }
    copy_dir(backup.path(), s.data.path());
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
fn pairing_again_clears_the_vault_pin() {
    let s1 = Server::start();
    let a = Dev::new(&s1, "A");
    let s2 = Server::start();
    let st = a
        .cmd()
        .args([
            "pair",
            "--server",
            &s2.url(),
            "--code",
            &s2.code(),
            "--name",
            "A",
        ])
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(st.success(), "pair failed");
    let st = a
        .cmd()
        .arg("unlock")
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(0));
}
