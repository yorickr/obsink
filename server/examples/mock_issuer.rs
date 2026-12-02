//! Test-only OpenID Connect issuer. Prints `issuer <url>` and serves discovery, JWKS,
//! authorization code with PKCE, device grant, refresh, and a `/mint` route for tests.
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use p256::ecdsa::SigningKey;
use p256::pkcs8::EncodePrivateKey;
use rand::random;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

struct Key {
    enc: EncodingKey,
    jwk: Value,
    pem_pub: Vec<u8>,
}

struct St {
    issuer: String,
    aud: String,
    sub: String,
    keys: [Key; 2],
    rotated: AtomicBool,
    jwks_hits: AtomicU32,
    codes: Mutex<HashMap<String, String>>,
    device_polls: Mutex<HashMap<String, u32>>,
    refresh: Mutex<HashMap<String, String>>,
}

type S = State<Arc<St>>;

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn rand_id() -> String {
    hex::encode(random::<[u8; 16]>())
}

fn make_key(kid: &'static str) -> Key {
    let sk = loop {
        if let Ok(k) = SigningKey::from_slice(&random::<[u8; 32]>()) {
            break k;
        }
    };
    let point = sk.verifying_key().to_sec1_bytes();
    let der = p256::SecretKey::from(sk.as_nonzero_scalar())
        .to_pkcs8_der()
        .unwrap();
    use p256::pkcs8::EncodePublicKey;
    let pem_pub = sk
        .verifying_key()
        .to_public_key_pem(Default::default())
        .unwrap()
        .into_bytes();
    Key {
        enc: EncodingKey::from_ec_der(der.as_bytes()),
        jwk: json!({"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": kid,
            "x": B64U.encode(&point[1..33]), "y": B64U.encode(&point[33..65])}),
        pem_pub,
    }
}

#[derive(Deserialize, Default)]
struct Mint {
    sub: Option<String>,
    aud: Option<String>,
    iss: Option<String>,
    exp: Option<i64>,
    nbf: Option<i64>,
    kid: Option<String>,
    alg: Option<String>,
}

fn mint(st: &St, m: Mint) -> String {
    let claims = json!({
        "iss": m.iss.unwrap_or_else(|| st.issuer.clone()),
        "sub": m.sub.unwrap_or_else(|| st.sub.clone()),
        "aud": m.aud.unwrap_or_else(|| st.aud.clone()),
        "iat": now(),
        "nbf": now() + m.nbf.unwrap_or(0),
        "exp": now() + m.exp.unwrap_or(300),
    });
    let kid = m.kid.unwrap_or_else(|| "k1".into());
    let key = if kid == "k2" {
        &st.keys[1]
    } else {
        &st.keys[0]
    };
    match m.alg.as_deref() {
        Some("none") => {
            let h = B64U.encode(json!({"alg": "none", "typ": "JWT", "kid": kid}).to_string());
            format!("{h}.{}.", B64U.encode(claims.to_string()))
        }
        Some("HS256") => {
            let mut h = Header::new(Algorithm::HS256);
            h.kid = Some(kid);
            jsonwebtoken::encode(
                &h,
                &claims,
                &EncodingKey::from_secret(&key.pem_pub).unwrap(),
            )
            .unwrap()
        }
        _ => {
            let mut h = Header::new(Algorithm::ES256);
            h.kid = Some(kid);
            jsonwebtoken::encode(&h, &claims, &key.enc).unwrap()
        }
    }
}

fn tokens(st: &St) -> Response {
    let refresh = rand_id();
    st.refresh
        .lock()
        .unwrap()
        .insert(refresh.clone(), String::new());
    Json(json!({"access_token": mint(st, Mint::default()), "token_type": "Bearer", "expires_in": 300, "refresh_token": refresh}))
        .into_response()
}

fn oauth_err(e: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"error": e}))).into_response()
}

async fn discovery(State(st): S) -> Json<Value> {
    let i = &st.issuer;
    Json(json!({
        "issuer": i,
        "jwks_uri": format!("{i}/jwks"),
        "authorization_endpoint": format!("{i}/authorize"),
        "token_endpoint": format!("{i}/token"),
        "device_authorization_endpoint": format!("{i}/device"),
    }))
}

async fn jwks(State(st): S) -> Json<Value> {
    st.jwks_hits.fetch_add(1, Ordering::SeqCst);
    let mut keys = vec![st.keys[0].jwk.clone()];
    if st.rotated.load(Ordering::SeqCst) {
        keys.push(st.keys[1].jwk.clone());
    }
    Json(json!({ "keys": keys }))
}

async fn authorize(State(st): S, Query(q): Query<HashMap<String, String>>) -> Response {
    let (Some(redirect), Some(state), Some(challenge)) = (
        q.get("redirect_uri"),
        q.get("state"),
        q.get("code_challenge"),
    ) else {
        return oauth_err("invalid_request");
    };
    if q.get("code_challenge_method").map(String::as_str) != Some("S256") {
        return oauth_err("invalid_request");
    }
    let code = rand_id();
    st.codes
        .lock()
        .unwrap()
        .insert(code.clone(), challenge.clone());
    let sep = if redirect.contains('?') { '&' } else { '?' };
    Redirect::to(&format!("{redirect}{sep}code={code}&state={state}")).into_response()
}

async fn device(State(st): S) -> Json<Value> {
    let dc = rand_id();
    st.device_polls.lock().unwrap().insert(dc.clone(), 0);
    Json(json!({
        "device_code": dc, "user_code": "WDJB-MJHT", "verification_uri": format!("{}/activate", st.issuer),
        "expires_in": 300, "interval": 1,
    }))
}

async fn token(State(st): S, Form(f): Form<HashMap<String, String>>) -> Response {
    let get = |k: &str| f.get(k).cloned().unwrap_or_default();
    match get("grant_type").as_str() {
        "authorization_code" => {
            let Some(challenge) = st.codes.lock().unwrap().remove(&get("code")) else {
                return oauth_err("invalid_grant");
            };
            if B64U.encode(Sha256::digest(get("code_verifier").as_bytes())) != challenge {
                return oauth_err("invalid_grant");
            }
            tokens(&st)
        }
        "urn:ietf:params:oauth:grant-type:device_code" => {
            let mut polls = st.device_polls.lock().unwrap();
            let Some(n) = polls.get_mut(&get("device_code")) else {
                return oauth_err("invalid_grant");
            };
            *n += 1;
            if *n < 2 {
                return oauth_err("authorization_pending");
            }
            polls.remove(&get("device_code"));
            drop(polls);
            tokens(&st)
        }
        "refresh_token" => {
            if st
                .refresh
                .lock()
                .unwrap()
                .remove(&get("refresh_token"))
                .is_none()
            {
                return oauth_err("invalid_grant");
            }
            tokens(&st)
        }
        _ => oauth_err("unsupported_grant_type"),
    }
}

#[tokio::main]
async fn main() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let issuer = format!("http://{}", listener.local_addr().unwrap());
    let st = Arc::new(St {
        aud: std::env::var("MOCK_AUD").unwrap_or_else(|_| "obsync".into()),
        sub: std::env::var("MOCK_SUB").unwrap_or_else(|_| "user-1".into()),
        issuer: issuer.clone(),
        keys: [make_key("k1"), make_key("k2")],
        rotated: AtomicBool::new(false),
        jwks_hits: AtomicU32::new(0),
        codes: Mutex::default(),
        device_polls: Mutex::default(),
        refresh: Mutex::default(),
    });
    let app = Router::new()
        .route("/.well-known/openid-configuration", get(discovery))
        .route("/jwks", get(jwks))
        .route("/authorize", get(authorize))
        .route("/device", post(device))
        .route("/token", post(token))
        .route(
            "/stats",
            get(|State(st): S| async move {
                Json(json!({"jwks_hits": st.jwks_hits.load(Ordering::SeqCst)}))
            }),
        )
        .route(
            "/rotate",
            post(|State(st): S| async move { st.rotated.store(true, Ordering::SeqCst) }),
        )
        .route(
            "/revoke-refresh",
            post(|State(st): S| async move { st.refresh.lock().unwrap().clear() }),
        )
        .route(
            "/mint",
            post(|State(st): S, Json(m): Json<Mint>| async move { mint(&st, m) }),
        )
        .with_state(st);
    println!("issuer {issuer}");
    std::io::stdout().flush().unwrap();
    axum::serve(listener, app).await.unwrap();
}
