use super::common::*;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::routes;
use serde_json::json;
use yrs::{Doc, ReadTxn, Transact};

#[tokio::test]
async fn two_clients_converge_through_server() {
    let s = start();
    let (_, _, mut a, mut b) = s.two_clients().await;
    let (da, db) = (Doc::new(), Doc::new());

    let u = edit(&da, 0, "hello");
    a.send(push_json("1", DOC, &u)).await;
    assert_eq!(a.recv().await["t"], "ack");
    let m = b.recv().await;
    assert_eq!(m["t"], "update");
    apply(&db, m["data"].as_str().unwrap());
    assert_eq!(text(&db), "hello");

    let ua = edit(&da, 0, "A:");
    let ub = edit(&db, 5, ":B");
    a.send(push_json("2", DOC, &ua)).await;
    b.send(push_json("3", DOC, &ub)).await;
    for (i, ws) in [&mut a, &mut b].into_iter().enumerate() {
        let mut got_ack = false;
        let mut got_update = false;
        while !(got_ack && got_update) {
            let m = ws.recv().await;
            match m["t"].as_str().unwrap() {
                "ack" => got_ack = true,
                "update" => {
                    got_update = true;
                    let d = if i == 0 { &da } else { &db };
                    apply(d, m["data"].as_str().unwrap());
                }
                t => panic!("unexpected {t}"),
            }
        }
    }
    assert_eq!(text(&da), "A:hello:B");
    assert_eq!(text(&da), text(&db));
}

#[tokio::test]
async fn reconnect_after_offline_edits() {
    let s = start();
    let (_, db_dev, mut a, b) = s.two_clients().await;
    let (da, db) = (Doc::new(), Doc::new());

    let mut b = b;
    a.request(push_json("1", DOC, &edit(&da, 0, "one"))).await;
    let m = b.recv().await;
    apply(&db, m["data"].as_str().unwrap());
    let cursor = m["seq"].as_i64().unwrap();
    drop(b);

    a.request(push_json("2", DOC, &edit(&da, 3, " two"))).await;
    let offline = edit(&db, 3, " B-offline");

    let mut b = s.ws(&s.login(&db_dev).await).await;
    let (frames, _) = b.pull(DOC, cursor).await;
    for m in frames {
        assert_eq!(m["t"], "update");
        apply(&db, m["data"].as_str().unwrap());
    }
    assert!(text(&db).contains("two") && text(&db).contains("B-offline"));
    b.request(push_json("3", DOC, &offline)).await;
    let m = a.recv().await;
    apply(&da, m["data"].as_str().unwrap());
    assert_eq!(text(&da), text(&db));
    assert!(text(&da).contains("B-offline") && text(&da).contains("two"));
}

#[tokio::test]
async fn compaction_serves_snapshot_then_tail() {
    let s = start();
    let mut a = s.ws(&s.pair("a").await).await;
    let da = Doc::new();
    for i in 0..4 {
        let at = text(&da).len() as u32;
        a.request(push_json("p", DOC, &edit(&da, at, &format!("{i}"))))
            .await;
    }
    let full = da
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    let r = a
        .request(
            json!({"t": "snapshot", "id": "s", "doc": DOC, "upto": 3, "data": B64.encode(&full)}),
        )
        .await;
    assert_eq!(r["t"], "ack");

    let mut b = s.ws(&s.pair("b").await).await;
    let (frames, _) = b.pull(DOC, 0).await;
    let db = Doc::new();
    let mut kinds = vec![];
    for m in frames {
        let t = m["t"].as_str().unwrap().to_string();
        if t == "snapshot" {
            assert_eq!(m["upto"], 3);
        } else {
            assert_eq!(m["seq"], 4);
        }
        apply(&db, m["data"].as_str().unwrap());
        kinds.push(t);
    }
    assert_eq!(kinds, vec!["snapshot", "update"]);
    assert_eq!(text(&db), "0123");

    let v = b
        .request(json!({"t": "versions", "id": "v", "doc": DOC}))
        .await;
    assert_eq!(v["list"][0]["upto"], 3);
}

#[tokio::test]
async fn blobs_verify_hash_and_auth() {
    let s = start();
    let token = s.pair("a").await;
    let c = &s.client;
    let body = b"attachment bytes".to_vec();
    let hash = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&body))
    };
    let url = s.http(&routes::blob(&hash));
    let put = |url: &str, token: Option<&str>| {
        let r = c.put(url).body(body.clone());
        match token {
            Some(t) => r.bearer_auth(t),
            None => r,
        }
        .send()
    };
    assert_eq!(put(&url, None).await.unwrap().status(), 401);
    let bad = s.http(&routes::blob(&"0".repeat(64)));
    assert_eq!(put(&bad, Some(&token)).await.unwrap().status(), 400);
    assert_eq!(put(&url, Some(&token)).await.unwrap().status(), 204);
    assert_eq!(
        c.head(&url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        c.get(&url)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .to_vec(),
        body
    );
    assert_eq!(
        c.get(&bad)
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
}

#[tokio::test]
async fn index_conflict_and_broadcast() {
    let s = start();
    let (_, _, mut a, mut b) = s.two_clients().await;
    assert_eq!(a.request(index_put("1", index_entry("a"))).await["rev"], 1);
    assert_eq!(b.recv().await["entry"]["rev"], 1);
    let r = b.request(index_put("2", index_entry("b"))).await;
    assert_eq!(r["t"], "reject");
    assert_eq!(r["reason"], "path_conflict");
    let m = b.index_pull().await;
    assert_eq!(m["entries"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn orphan_doc_update_is_accepted_without_an_index_entry() {
    let s = start();
    let mut a = s.ws(&s.pair("a").await).await;
    let da = Doc::new();
    let r = a.push_text(&da, "1", 0, "orphan").await;
    assert_eq!(r["t"], "ack");
    assert_eq!(r["seq"], 1);
    let idx = a.index_pull().await;
    assert_eq!(idx["entries"].as_array().unwrap().len(), 0);

    let mut b = s.ws(&s.pair("b").await).await;
    let (frames, synced) = b.pull(DOC, 0).await;
    let db = Doc::new();
    for m in frames {
        assert_eq!(m["t"], "update");
        apply(&db, m["data"].as_str().unwrap());
    }
    assert_eq!(synced["seq"], 1);
    assert_eq!(text(&db), "orphan");
}

#[tokio::test]
async fn compaction_with_a_lower_upto_is_ignored() {
    let s = start();
    let mut a = s.ws(&s.pair("a").await).await;
    let da = Doc::new();
    for i in 0..5 {
        let at = text(&da).len() as u32;
        a.push_text(&da, "p", at, &i.to_string()).await;
    }
    let full = full_state(&da);
    let snap = |id: &str, upto: i64, data: &str| json!({"t": "snapshot", "id": id, "doc": DOC, "upto": upto, "data": data});
    assert_eq!(a.request(snap("s1", 4, &full)).await["t"], "ack");
    let r = a.request(snap("s2", 3, "AAAA")).await;
    assert_eq!(r["t"], "ack");
    assert_eq!(a.versions().await, vec![4]);
    assert_eq!(a.request(snap("s3", 4, "AAAA")).await["t"], "ack");
    assert_eq!(a.versions().await, vec![4]);
    assert_eq!(a.request(snap("s4", 9, "AAAA")).await["t"], "error");
    let g = a
        .request(json!({"t": "get_snapshot", "id": "g", "doc": DOC, "upto": 4}))
        .await;
    let db = Doc::new();
    apply(&db, g["data"].as_str().unwrap());
    assert_eq!(text(&db), "01234");
}

#[tokio::test]
async fn two_devices_compacting_at_once_leave_one_consistent_history() {
    let s = start();
    let (_, _, mut a, mut b) = s.two_clients().await;
    let da = Doc::new();
    for i in 0..5 {
        let at = text(&da).len() as u32;
        a.push_text(&da, "p", at, &i.to_string()).await;
    }
    let full = full_state(&da);
    for _ in 0..5 {
        b.recv().await;
    }
    a.send(json!({"t": "snapshot", "id": "sa", "doc": DOC, "upto": 5, "data": full}))
        .await;
    b.send(json!({"t": "snapshot", "id": "sb", "doc": DOC, "upto": 3, "data": full}))
        .await;
    assert_eq!(a.recv().await["t"], "ack");
    assert_eq!(b.recv().await["t"], "ack");
    let v = a.versions().await;
    assert!(v == vec![5] || v == vec![3, 5], "{v:?}");

    let mut c = s.ws(&s.pair("c").await).await;
    let (frames, synced) = c.pull(DOC, 0).await;
    let dc = Doc::new();
    for m in frames {
        assert!(m["t"] == "snapshot" || m["t"] == "update", "unexpected {m}");
        apply(&dc, m["data"].as_str().unwrap());
    }
    assert_eq!(synced["seq"], 5);
    assert_eq!(text(&dc), "01234");
}

#[tokio::test]
async fn blob_file_matches_upload() {
    let s = start();
    let token = s.pair("a").await;
    let body = b"durable attachment".to_vec();
    let hash = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&body))
    };
    let r = s
        .client
        .put(s.http(&routes::blob(&hash)))
        .bearer_auth(&token)
        .body(body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 204);
    let dir = s.data.path().join("blobs");
    assert_eq!(std::fs::read(dir.join(&hash)).unwrap(), body);
    for e in std::fs::read_dir(&dir).unwrap() {
        let n = e.unwrap().file_name().to_string_lossy().to_string();
        assert!(!n.contains(".tmp"), "leftover {n}");
    }
}

#[tokio::test]
async fn head_rejects_truncated_blob() {
    let s = start();
    let token = s.pair("a").await;
    let body = b"truncate me please, long enough".to_vec();
    let hash = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&body))
    };
    let put = || async {
        s.client
            .put(s.http(&routes::blob(&hash)))
            .bearer_auth(&token)
            .body(body.clone())
            .send()
            .await
            .unwrap()
    };
    let head = || async {
        s.client
            .head(s.http(&routes::blob(&hash)))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status()
    };
    assert_eq!(put().await.status(), 204);
    assert_eq!(head().await, 200);
    let path = s.data.path().join("blobs").join(&hash);
    let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    f.set_len(body.len() as u64 / 2).unwrap();
    drop(f);
    assert_eq!(head().await, 404);
    assert_eq!(put().await.status(), 204);
    assert_eq!(head().await, 200);
    let r = s
        .client
        .get(s.http(&routes::blob(&hash)))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.bytes().await.unwrap().to_vec(), body);
}

async fn ready_epoch(s: &Server, session: &str) -> String {
    let mut ws = s.ws_raw(session).await;
    let m = ws.recv().await;
    assert_eq!(m["t"], "ready");
    m["epoch"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn ready_carries_epoch() {
    let s = start();
    let session = s.pair("a").await;
    let first = ready_epoch(&s, &session).await;
    assert_eq!(first.len(), 16);
    assert_eq!(ready_epoch(&s, &session).await, first);
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    db.execute(
        "UPDATE vault SET v = 'ffffffffffffffff' WHERE k = 'epoch'",
        [],
    )
    .unwrap();
    drop(db);
    let after = ready_epoch(&s, &session).await;
    assert_ne!(after, first);
    assert_eq!(after, "ffffffffffffffff");
}

#[tokio::test]
async fn restore_changes_epoch() {
    let mut s = start();
    let session = s.pair("a").await;
    let before = ready_epoch(&s, &session).await;
    let backup = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(backup.path().join("blobs")).unwrap();
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    db.execute(
        "VACUUM INTO ?",
        [backup.path().join("sync.db").to_str().unwrap()],
    )
    .unwrap();
    drop(db);
    let bdir = backup.path().to_str().unwrap();
    assert!(!s.admin(&["restore", bdir]).status.success());
    s.stop();
    let out = s.admin(&["restore", bdir]);
    assert!(out.status.success(), "{out:?}");
    s.restart(&[]);
    s.client = reqwest::Client::new();
    let session = s.pair("b").await;
    assert_ne!(ready_epoch(&s, &session).await, before);
}

#[tokio::test]
async fn blob_versions_lists_old_blobs() {
    use sha2::{Digest, Sha256};
    let s = start();
    let token = s.pair("a").await;
    let mut a = s.ws(&token).await;
    let mut hashes = vec![];
    for (i, body) in [b"first blob".to_vec(), b"second blob, longer".to_vec()]
        .into_iter()
        .enumerate()
    {
        let hash = hex::encode(Sha256::digest(&body));
        let r = s
            .client
            .put(s.http(&routes::blob(&hash)))
            .bearer_auth(&token)
            .body(body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 204);
        let mut e = index_entry("a");
        e["type"] = json!("blob");
        e["blob"] = json!(hash);
        let r = a.request(index_put(&i.to_string(), e)).await;
        assert_eq!(r["t"], "ack");
        hashes.push(hash);
    }
    let r = a
        .request(json!({"t": "blob_versions", "id": "v", "file": "a".repeat(32)}))
        .await;
    assert_eq!(r["t"], "blob_versions");
    let list = r["list"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["blob"], hashes[1]);
    assert_eq!(list[1]["blob"], hashes[0]);
    assert!(list[0]["rev"].as_i64() > list[1]["rev"].as_i64());
    assert_eq!(list[0]["size"], 19);
}

#[tokio::test]
async fn index_put_rejects_an_unknown_type() {
    let s = start();
    let mut a = s.ws(&s.pair("a").await).await;
    let mut entry = index_entry("a");
    entry["type"] = json!("folder");
    let r = a.request(index_put("1", entry)).await;
    assert_eq!(r["t"], "error");
    assert_eq!(r["message"], "bad type");
}

#[tokio::test]
async fn stored_row_with_an_unknown_type_is_sent_unchanged() {
    let s = start();
    let mut a = s.ws(&s.pair("a").await).await;
    assert_eq!(a.request(index_put("1", index_entry("a"))).await["t"], "ack");
    let db = rusqlite::Connection::open(s.db_path()).unwrap();
    db.execute("UPDATE files SET type = 'folder'", []).unwrap();
    assert_eq!(a.index_pull().await["entries"][0]["type"], "folder");
}
