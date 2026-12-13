use super::common::*;
use obsink_protocol::routes;
use serde_json::json;
use sha2::{Digest, Sha256};
use yrs::Doc;

#[tokio::test]
async fn backup_opens_and_matches() {
    let mut s = start();
    let token = s.pair("a").await;
    let mut a = s.ws(&token).await;
    let body = b"blob for backup".to_vec();
    let hash = hex::encode(Sha256::digest(&body));
    let r = s
        .client
        .put(s.http(&routes::blob(&hash)))
        .bearer_auth(&token)
        .body(body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 204);
    let mut e = index_entry("a");
    e["type"] = json!("blob");
    e["blob"] = json!(hash);
    assert_eq!(a.request(index_put("1", e)).await["t"], "ack");
    let u = edit(&Doc::new(), 0, "hello");
    a.send(push_json("2", DOC, &u)).await;
    assert_eq!(a.recv().await["t"], "ack");

    let dest = tempfile::tempdir().unwrap();
    let d = dest.path().to_str().unwrap();
    let out = s.admin(&["backup", d]);
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("1 blobs copied"));

    let mut db = open_db(dest.path().join("sync.db"));
    let intact = "SELECT integrity_check = 'ok' AS value FROM pragma_integrity_check";
    assert_eq!(int(&mut db, intact), 1);
    assert_eq!(int(&mut db, "SELECT count(*) AS value FROM files"), 1);
    assert!(int(&mut db, "SELECT count(*) AS value FROM updates") >= 1);
    drop(db);
    assert_eq!(
        std::fs::read(dest.path().join("blobs").join(&hash)).unwrap(),
        body
    );

    let out = s.admin(&["backup", d]);
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("0 blobs copied"));

    s.stop();
    let fresh = tempfile::tempdir().unwrap();
    let out = std::process::Command::new(BIN)
        .env("OBSINK_DATA", fresh.path())
        .args(["restore", d])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        std::fs::read(fresh.path().join("blobs").join(&hash)).unwrap(),
        body
    );
    let mut db = open_db(fresh.path().join("sync.db"));
    assert_eq!(int(&mut db, "SELECT count(*) AS value FROM files"), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn failed_backup_keeps_the_previous_one() {
    let s = start();
    let dest = tempfile::tempdir().unwrap();
    let d = dest.path().to_str().unwrap();
    assert!(s.admin(&["backup", d]).status.success());
    let before = std::fs::read(dest.path().join("sync.db")).unwrap();

    // A file size limit makes the next write of the database fail, like a full disk.
    let out = std::process::Command::new("sh")
        .args(["-c", "trap '' XFSZ; ulimit -f 64; exec \"$0\" backup \"$1\"", BIN, d])
        .env("OBSINK_DATA", s.data.path())
        .output()
        .unwrap();
    assert!(!out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("cannot back up database"), "{out:?}");
    assert_eq!(std::fs::read(dest.path().join("sync.db")).unwrap(), before);
}
