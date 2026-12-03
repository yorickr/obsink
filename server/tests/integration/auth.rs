use super::common::*;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use obsink_protocol::auth::new_signing_key;
use obsink_protocol::routes;
use obsink_protocol::testkit::free_port;
use serde_json::json;
use std::process::Command;
use std::time::Duration;

#[tokio::test]
async fn bad_session_is_closed() {
    let s = start();
    assert!(s.ws_auth_closes("nope").await);
}

#[tokio::test]
async fn device_key_session_works_on_http_and_ws() {
    let s = start();
    let r = s.get_json(routes::AUTH_CONFIG).await;
    assert_eq!(r, json!({"methods": ["device_key"], "oidc": null}));
    let d = s.pair_dev("a").await;
    let session = s.login(&d).await;
    assert_eq!(session.len(), 64);
    assert_eq!(s.vault_status(&session).await, 200);
    assert_eq!(s.vault_status("0".repeat(64).as_str()).await, 401);
    let mut ws = s.ws(&session).await;
    ws.ping().await;
    let out = String::from_utf8(s.admin(&["devices", "list"]).stdout).unwrap();
    assert!(
        out.contains(&d.id) && out.contains("\ta\t") && out.contains("device_key"),
        "{out}"
    );
}

#[tokio::test]
async fn pair_rejects_a_bad_pubkey() {
    let s = start();
    let r = s
        .post_json(
            routes::PAIR,
            json!({"code": s.code, "name": "a", "pubkey": B64.encode([4u8; 65])}),
        )
        .await;
    assert_eq!(r.status(), 400);
}

#[tokio::test]
async fn reused_nonce_fails() {
    let s = start();
    let d = s.pair_dev("a").await;
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 200);
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
}

#[tokio::test]
async fn expired_nonce_fails() {
    let s = start();
    let d = s.pair_dev("a").await;
    let nonce = s.challenge(&d.id).await;
    tokio::time::sleep(Duration::from_secs(31)).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
}

#[tokio::test]
async fn signature_from_another_device_key_fails() {
    let s = start();
    let a = s.pair_dev("a").await;
    let b = s.pair_dev("b").await;
    let nonce = s.challenge(&a.id).await;
    let r = s.key_login(&a.id, &b.key, &nonce).await;
    assert_eq!(r.status(), 401);
    let body = r.text().await.unwrap();
    let nonce = s.challenge(&a.id).await;
    let r = s.key_login(&b.id, &b.key, &nonce).await;
    assert_eq!(r.status(), 401);
    assert_eq!(r.text().await.unwrap(), body);
}

#[tokio::test]
async fn unknown_device_gets_a_nonce_and_then_fails() {
    let s = start();
    let key = new_signing_key();
    let nonce = s.challenge("ffffffffffffffff").await;
    assert_eq!(B64.decode(&nonce).unwrap().len(), 32);
    assert_eq!(
        s.key_login("ffffffffffffffff", &key, &nonce).await.status(),
        401
    );
}

#[tokio::test]
async fn expired_session_gives_401_and_closes_ws() {
    let s = start_with(&[("OBSINK_SESSION_TTL_SECS", "2")]);
    let session = s.pair("a").await;
    let mut ws = s.ws(&session).await;
    assert_eq!(s.vault_status(&session).await, 200);
    tokio::time::sleep(Duration::from_millis(2300)).await;
    assert_eq!(s.vault_status(&session).await, 401);
    assert!(ws.closed().await);
    assert!(s.ws_auth_closes(&session).await);
}

#[tokio::test]
async fn reauth_keeps_ws_open_past_expiry() {
    let s = start_with(&[("OBSINK_SESSION_TTL_SECS", "2")]);
    let d = s.pair_dev("a").await;
    let mut ws = s.ws(&s.login(&d).await).await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let fresh = s.login(&d).await;
    let m = ws.request(json!({"t": "reauth", "session": fresh})).await;
    assert_eq!(m["t"], "reauthed");
    assert!(m["expires"].as_i64().unwrap() > 0);
    tokio::time::sleep(Duration::from_millis(1600)).await;
    ws.ping().await;
    let other = s.pair("b").await;
    ws.send(json!({"t": "reauth", "session": other})).await;
    assert!(ws.closed().await);
}

#[tokio::test]
async fn revoke_drops_a_live_session() {
    let s = start();
    let d = s.pair_dev("a").await;
    let session = s.login(&d).await;
    let mut ws = s.ws(&session).await;
    let out = s.admin(&["devices", "revoke", &d.id]);
    assert!(out.status.success());
    assert_eq!(s.vault_status(&session).await, 401);
    ws.send(json!({"t": "ping"})).await;
    assert!(ws.closed().await);
    let nonce = s.challenge(&d.id).await;
    assert_eq!(s.key_login(&d.id, &d.key, &nonce).await.status(), 401);
    assert!(!s.admin(&["devices", "revoke", &d.id]).status.success());
}

fn refuses(env: &[(&str, &str)], needle: &str) {
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(BIN)
        .env("OBSINK_DATA", dir.path())
        .env("OBSINK_BIND", format!("127.0.0.1:{}", free_port()))
        .envs(env.iter().copied())
        .output()
        .unwrap();
    assert!(!out.status.success());
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(err.contains(needle), "{err}");
}

#[test]
fn start_refuses_unsafe_auth_settings() {
    refuses(
        &[
            ("OBSINK_OIDC_ISSUER", "http://127.0.0.1:1"),
            ("OBSINK_OIDC_CLIENT_ID", "obsink"),
        ],
        "OBSINK_OIDC_ALLOWED_SUBS",
    );
    refuses(
        &[("OBSINK_AUTH_DEVICE_KEY", "false")],
        "all login methods are off",
    );
}
