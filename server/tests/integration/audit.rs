use super::common::*;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};

async fn audit_pull(ws: &mut Ws) -> (Vec<Value>, Vec<Value>) {
    let m = ws
        .request(json!({"t": "audit_pull", "id": "ap", "after": 0, "limit": 1000}))
        .await;
    assert_eq!(m["t"], "audit");
    (
        m["rows"].as_array().unwrap().clone(),
        m["devices"].as_array().unwrap().clone(),
    )
}

fn kinds<'a>(rows: &'a [Value], kind: &str) -> Vec<&'a Value> {
    rows.iter().filter(|r| r["kind"] == kind).collect()
}

#[tokio::test]
async fn audit_stamps_the_device_on_server_events() {
    let s = start();
    let (da, db, mut a, mut b) = s.two_clients().await;
    assert_eq!(a.request(push_json("1", DOC, b"abc")).await["seq"], 1);
    assert_eq!(
        a.request(index_put("2", index_entry("a"))).await["t"],
        "ack"
    );
    b.send(index_put("3", index_entry("b"))).await;
    loop {
        let m = b.recv().await;
        if m["t"] == "reject" {
            break;
        }
    }
    let (rows, devices) = audit_pull(&mut b).await;
    let push = kinds(&rows, "push");
    assert_eq!(push.len(), 1);
    assert_eq!(push[0]["device"], da.id.as_str());
    assert_eq!(push[0]["doc"], DOC);
    assert_eq!(push[0]["seq"], 1);
    assert_eq!(push[0]["size"], 3);
    assert!(push[0]["time"].as_i64().unwrap() > 1_600_000_000);
    assert_eq!(kinds(&rows, "index_put")[0]["device"], da.id.as_str());
    let conflict = kinds(&rows, "path_conflict");
    assert_eq!(conflict[0]["device"], db.id.as_str());
    assert_eq!(conflict[0]["doc"], "b".repeat(32));
    let connects: Vec<_> = kinds(&rows, "connect")
        .iter()
        .map(|r| r["device"].clone())
        .collect();
    assert!(connects.contains(&json!(da.id)) && connects.contains(&json!(db.id)));
    assert_eq!(kinds(&rows, "auth_ok").len(), 2);
    assert_eq!(kinds(&rows, "pair").len(), 2);
    assert!(
        devices
            .iter()
            .any(|d| d["id"] == da.id.as_str() && d["name"] == "a")
    );
}

#[tokio::test]
async fn audit_put_checks_kind_and_size_and_stamps_device_and_time() {
    let s = start();
    let d = s.pair_dev("a").await;
    let mut ws = s.ws(&s.login(&d).await).await;
    let put = |kind: &str, bytes: &[u8]| json!({"t": "audit_put", "id": "p", "kind": kind, "payload": B64.encode(bytes)});
    assert_eq!(ws.request(put("push", b"x")).await["t"], "error");
    assert_eq!(ws.request(put("nonsense", b"x")).await["t"], "error");
    assert_eq!(ws.request(put("Conflict", b"x")).await["t"], "error");
    assert_eq!(
        ws.request(put("conflict", &vec![0u8; 4097])).await["t"],
        "error"
    );
    let r = ws
        .request(json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": "!!"}))
        .await;
    assert_eq!(r["t"], "error");
    let r = ws.request(json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": B64.encode(b"sealed"), "device": "evil", "time": 5})).await;
    assert_eq!(r["t"], "ack");
    assert_eq!(ws.request(put("error", &vec![1u8; 4096])).await["t"], "ack");
    let (rows, _) = audit_pull(&mut ws).await;
    let c = kinds(&rows, "conflict");
    assert_eq!(c.len(), 1);
    assert_eq!(c[0]["device"], d.id.as_str());
    assert!(c[0]["time"].as_i64().unwrap() > 1_600_000_000);
    assert_eq!(c[0]["payload"], B64.encode(b"sealed"));
    assert_eq!(kinds(&rows, "error").len(), 1);
    assert!(kinds(&rows, "push").is_empty());
}

#[tokio::test]
async fn audit_keeps_only_the_newest_rows() {
    let s = start_with(&[("OBSINK_AUDIT_MAX_ROWS", "5")]);
    let d = s.pair_dev("a").await;
    let mut ws = s.ws(&s.login(&d).await).await;
    for i in 0..10u8 {
        let r = ws
            .request(
                json!({"t": "audit_put", "id": "p", "kind": "error", "payload": B64.encode([i])}),
            )
            .await;
        assert_eq!(r["t"], "ack");
    }
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(rows.len(), 5);
    let last: Vec<&str> = rows
        .iter()
        .rev()
        .take(3)
        .map(|r| r["payload"].as_str().unwrap())
        .collect();
    assert_eq!(
        last,
        vec![B64.encode([9u8]), B64.encode([8u8]), B64.encode([7u8])]
    );
}

#[tokio::test]
async fn devices_cannot_delete_audit_rows() {
    let s = start();
    let d = s.pair_dev("a").await;
    let mut ws = s.ws(&s.login(&d).await).await;
    let (before, _) = audit_pull(&mut ws).await;
    for m in [
        json!({"t": "audit_delete", "id": "x", "before": 99999999999i64}),
        json!({"t": "audit_clear", "id": "x"}),
    ] {
        assert_eq!(ws.request(m).await["t"], "error");
    }
    let (after, _) = audit_pull(&mut ws).await;
    assert!(after.len() >= before.len());
}

#[tokio::test]
async fn audit_records_failed_logins_revoke_and_the_admin_listing_hides_payloads() {
    let s = start();
    let d = s.pair_dev("a").await;
    let other = s.pair_dev("b").await;
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 200);
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &other.key, &nonce).await.status(), 401);
    let mut ws = s.ws(&s.login(&other).await).await;
    let r = ws.request(json!({"t": "audit_put", "id": "p", "kind": "conflict", "payload": B64.encode(b"secret-path.md")})).await;
    assert_eq!(r["t"], "ack");
    assert!(s.admin(&["devices", "revoke", &d.id]).status.success());
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(kinds(&rows, "nonce_reuse")[0]["device"], d.id.as_str());
    assert_eq!(kinds(&rows, "auth_fail")[0]["device"], d.id.as_str());
    assert_eq!(kinds(&rows, "revoke")[0]["device"], d.id.as_str());
    let out = String::from_utf8(s.admin(&["audit"]).stdout).unwrap();
    assert!(out.contains("\tconflict\t"), "{out}");
    assert!(out.contains("<encrypted>"), "{out}");
    assert!(!out.contains("secret-path"), "{out}");
    let none = String::from_utf8(s.admin(&["audit", "--since", "0s"]).stdout).unwrap();
    assert!(none.lines().count() <= out.lines().count());
    assert!(!s.admin(&["audit", "--since", "bogus"]).status.success());
}

#[tokio::test]
async fn audit_records_an_oversize_frame() {
    let s = start();
    let d = s.pair_dev("a").await;
    let token = s.login(&d).await;
    assert!(s.oversize_closes(&token, 64 * 1024 * 1024 + 1).await);
    let mut ws = s.ws(&token).await;
    let (rows, _) = audit_pull(&mut ws).await;
    assert_eq!(kinds(&rows, "oversize")[0]["device"], d.id.as_str());
}
