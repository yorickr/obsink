use super::common::*;
use obsink_protocol::routes;
use obsink_protocol::testkit::{Issuer, env_refs, issuer};
use serde_json::{Value, json};

fn mock_issuer() -> Issuer {
    issuer()
}

trait Mock {
    async fn mint(&self, v: Value) -> String;
    async fn jwks_hits(&self) -> u64;
}

impl Mock for Issuer {
    async fn mint(&self, v: Value) -> String {
        reqwest::Client::new()
            .post(format!("{}/mint", self.url))
            .json(&v)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
    }

    async fn jwks_hits(&self) -> u64 {
        let v: Value = reqwest::get(format!("{}/stats", self.url))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        v["jwks_hits"].as_u64().unwrap()
    }
}

fn oidc_server(iss: &Issuer) -> Server {
    let mut env = iss.oidc_env("user-1, user-2");
    env.push(("OBSINK_AUTH_DEVICE_KEY".into(), "false".into()));
    start_with(&env_refs(&env))
}

const OIDC_DEV: &str = "00112233445566778899aabbccddeeff";

async fn oidc_login(s: &Server, token: &str) -> reqwest::Response {
    s.login_raw(
        json!({"method": "oidc", "access_token": token, "device_id": OIDC_DEV, "name": "phone"}),
    )
    .await
}

#[tokio::test]
async fn a_revoked_oidc_device_cannot_log_in_again() {
    let iss = mock_issuer();
    let s = oidc_server(&iss);
    let token = iss.mint(json!({})).await;
    assert_eq!(oidc_login(&s, &token).await.status(), 200);
    let id = format!("oidc:{OIDC_DEV}");
    assert!(s.admin(&["devices", "revoke", &id]).status.success());
    assert_eq!(oidc_login(&s, &token).await.status(), 401);
    let out = String::from_utf8(s.admin(&["devices", "list"]).stdout).unwrap();
    assert!(!out.contains(&id), "{out}");
}

#[tokio::test]
async fn oidc_login_checks_the_token() {
    let iss = mock_issuer();
    let s = oidc_server(&iss);
    assert!(s.code.is_none());
    let cfg = s.get_json(routes::AUTH_CONFIG).await;
    assert_eq!(cfg["methods"], json!(["oidc"]));
    assert_eq!(
        cfg["oidc"],
        json!({"issuer": iss.url, "client_id": "obsink", "scopes": "openid offline_access"})
    );
    let r = s
        .post_json(
            routes::PAIR,
            json!({"code": "X", "name": "a", "pubkey": "AA=="}),
        )
        .await;
    assert_eq!(r.status(), 404);

    let r = oidc_login(&s, &iss.mint(json!({})).await).await;
    assert_eq!(r.status(), 200);
    let session = r.json::<Value>().await.unwrap()["session"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(s.vault_status(&session).await, 200);
    let mut ws = s.ws(&session).await;
    ws.ping().await;
    let out = String::from_utf8(s.admin(&["devices", "list"]).stdout).unwrap();
    assert!(
        out.contains(&format!("oidc:{OIDC_DEV}\tphone")) && out.contains("\toidc"),
        "{out}"
    );
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"sub": "user-2"})).await)
            .await
            .status(),
        200
    );

    let bad = [
        json!({"iss": "http://evil.example"}),
        json!({"aud": "someone-else"}),
        json!({"exp": -120}),
        json!({"nbf": 120}),
        json!({"sub": "intruder"}),
        json!({"alg": "none"}),
        json!({"alg": "HS256"}),
    ];
    for b in bad {
        assert_eq!(
            oidc_login(&s, &iss.mint(b.clone()).await).await.status(),
            401,
            "{b}"
        );
    }
    assert_eq!(oidc_login(&s, "opaque-access-token").await.status(), 401);
    let r = s
        .login_raw(json!({"method": "oidc", "access_token": iss.mint(json!({})).await, "device_id": "short", "name": "x"}))
        .await;
    assert_eq!(r.status(), 401);
    let r = s
        .login_raw(json!({"method": "device_key", "device_id": "x", "nonce": "x", "sig": "x"}))
        .await;
    assert_eq!(r.status(), 401);
}

#[tokio::test]
async fn oidc_unknown_kid_refetches_jwks_once() {
    let iss = mock_issuer();
    let s = oidc_server(&iss);
    assert_eq!(iss.jwks_hits().await, 1);
    reqwest::Client::new()
        .post(format!("{}/rotate", iss.url))
        .send()
        .await
        .unwrap();
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"kid": "k2"})).await)
            .await
            .status(),
        200
    );
    assert_eq!(iss.jwks_hits().await, 2);
    assert_eq!(
        oidc_login(&s, &iss.mint(json!({"kid": "k9"})).await)
            .await
            .status(),
        401
    );
    assert_eq!(iss.jwks_hits().await, 2);
}
