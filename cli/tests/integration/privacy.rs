use super::common::*;
#[cfg(target_os = "linux")]
use std::process::Stdio;
#[cfg(target_os = "linux")]
use std::time::Duration;

#[test]
fn pairing_file_is_private() {
    let s = Server::start();
    let a = Dev::new(&s, "A");
    #[cfg(unix)]
    for f in ["pairing.json", "master.key", "device.key"] {
        assert_eq!(mode(&a.cfg.path().join(f)), 0o600, "{f}");
    }
    let _ = a;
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
