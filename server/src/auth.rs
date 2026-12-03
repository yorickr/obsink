use crate::AppState;
use crate::db::Db;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use obsink_protocol::auth::{discovery_url, parse_pubkey, signed_message};
use obsink_protocol::http::{
    AuthConfig, ChallengeReq, ChallengeResp, LoginReq, LoginResp, OidcInfo,
};
use obsink_protocol::ids::is_hex;
use obsink_protocol::time::now_secs;
use p256::ecdsa::Signature;
use p256::ecdsa::signature::Verifier;
use rand::random;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

pub const MAX_CHALLENGES: usize = 10_000;
const CHALLENGE_TTL: Duration = Duration::from_secs(30);
const JWKS_REFETCH: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Session {
    pub device: String,
    pub method: &'static str,
    pub expires: i64,
    pub deadline: Instant,
}

pub struct OidcCfg {
    pub issuer: String,
    pub client_id: String,
    pub audience: String,
    pub scopes: String,
    pub allowed_subs: HashSet<String>,
}

pub struct Oidc {
    pub cfg: OidcCfg,
    jwks_uri: String,
    jwks: RwLock<JwkSet>,
    last_refetch: Mutex<Option<Instant>>,
    http: reqwest::Client,
}

pub struct Auth {
    pub device_key: bool,
    pub oidc: Option<Oidc>,
    pub ttl: Duration,
    sessions: Mutex<HashMap<String, Session>>,
    challenges: Mutex<HashMap<String, (String, Instant)>>,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

async fn get_json(http: &reqwest::Client, url: &str) -> Result<Value, String> {
    let r = http
        .get(url)
        .send()
        .await
        .map_err(|e| format!("{url}: {e}"))?;
    if !r.status().is_success() {
        return Err(format!("{url}: status {}", r.status()));
    }
    r.json().await.map_err(|e| format!("{url}: {e}"))
}

async fn fetch_jwks(http: &reqwest::Client, url: &str) -> Result<JwkSet, String> {
    serde_json::from_value(get_json(http, url).await?).map_err(|e| format!("{url}: {e}"))
}

impl Oidc {
    async fn discover(cfg: OidcCfg) -> Result<Oidc, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        let url = discovery_url(&cfg.issuer);
        let doc = get_json(&http, &url).await?;
        let jwks_uri = doc["jwks_uri"]
            .as_str()
            .ok_or("discovery document has no jwks_uri")?
            .to_string();
        let jwks = fetch_jwks(&http, &jwks_uri).await?;
        Ok(Oidc {
            cfg,
            jwks_uri,
            jwks: RwLock::new(jwks),
            last_refetch: Mutex::new(None),
            http,
        })
    }

    fn find(&self, kid: Option<&str>) -> Option<jsonwebtoken::jwk::Jwk> {
        let set = self.jwks.read().unwrap();
        match kid {
            Some(k) => set.find(k).cloned(),
            None if set.keys.len() == 1 => set.keys.first().cloned(),
            None => None,
        }
    }

    async fn refetch(&self) {
        {
            let mut last = self.last_refetch.lock().unwrap();
            if last.is_some_and(|t| t.elapsed() < JWKS_REFETCH) {
                return;
            }
            *last = Some(Instant::now());
        }
        match fetch_jwks(&self.http, &self.jwks_uri).await {
            Ok(set) => *self.jwks.write().unwrap() = set,
            Err(e) => eprintln!("jwks refetch failed: {e}"),
        }
    }

    /// Returns the `sub` of a valid, allowed access token.
    async fn verify(&self, token: &str) -> Option<String> {
        #[derive(Deserialize)]
        struct Claims {
            sub: String,
        }
        let header = jsonwebtoken::decode_header(token).ok()?;
        if !matches!(
            header.alg,
            Algorithm::RS256 | Algorithm::ES256 | Algorithm::EdDSA
        ) {
            return None;
        }
        let jwk = match self.find(header.kid.as_deref()) {
            Some(j) => j,
            None => {
                self.refetch().await;
                self.find(header.kid.as_deref())?
            }
        };
        let key = DecodingKey::from_jwk(&jwk).ok()?;
        let mut v = Validation::new(header.alg);
        v.leeway = 60;
        v.validate_nbf = true;
        v.set_issuer(&[&self.cfg.issuer]);
        v.set_audience(&[&self.cfg.audience]);
        v.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        let data = jsonwebtoken::decode::<Claims>(token, &key, &v).ok()?;
        self.cfg
            .allowed_subs
            .contains(&data.claims.sub)
            .then_some(data.claims.sub)
    }
}

impl Auth {
    pub fn new(device_key: bool, oidc: Option<Oidc>, ttl: Duration) -> Auth {
        Auth {
            device_key,
            oidc,
            ttl,
            sessions: Mutex::new(HashMap::new()),
            challenges: Mutex::new(HashMap::new()),
        }
    }

    /// Reads the auth settings from the environment. Refuses unsafe or empty settings.
    pub async fn from_env() -> Result<Auth, String> {
        let device_key = env("OBSINK_AUTH_DEVICE_KEY").is_none_or(|v| v != "false" && v != "0");
        let ttl = Duration::from_secs(crate::env_num("OBSINK_SESSION_TTL_SECS", 3600u64).max(1));
        let oidc = match env("OBSINK_OIDC_ISSUER") {
            None => None,
            Some(issuer) => {
                let client_id =
                    env("OBSINK_OIDC_CLIENT_ID").ok_or("OBSINK_OIDC_CLIENT_ID is not set")?;
                let allowed_subs: HashSet<String> = env("OBSINK_OIDC_ALLOWED_SUBS")
                    .unwrap_or_default()
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if allowed_subs.is_empty() {
                    return Err("OIDC is enabled but OBSINK_OIDC_ALLOWED_SUBS is empty. Any IdP user could log in.".into());
                }
                let cfg = OidcCfg {
                    audience: env("OBSINK_OIDC_AUDIENCE").unwrap_or_else(|| client_id.clone()),
                    scopes: env("OBSINK_OIDC_SCOPES")
                        .unwrap_or_else(|| "openid offline_access".into()),
                    issuer,
                    client_id,
                    allowed_subs,
                };
                Some(Oidc::discover(cfg).await?)
            }
        };
        if !device_key && oidc.is_none() {
            return Err(
                "all login methods are off. Enable device keys or set OBSINK_OIDC_ISSUER.".into(),
            );
        }
        Ok(Auth::new(device_key, oidc, ttl))
    }

    fn issue(&self, device: String, method: &'static str) -> (String, i64) {
        let token = hex::encode(random::<[u8; 32]>());
        let expires = now_secs() + self.ttl.as_secs() as i64;
        let now = Instant::now();
        let mut m = self.sessions.lock().unwrap();
        m.retain(|_, s| s.deadline > now);
        m.insert(
            token.clone(),
            Session {
                device,
                method,
                expires,
                deadline: now + self.ttl,
            },
        );
        (token, expires)
    }

    /// Returns a live session. Drops it when it expired or its device was revoked.
    pub fn session(&self, db: &Db, token: &str) -> Option<Session> {
        let s = self.sessions.lock().unwrap().get(token).cloned()?;
        if s.deadline <= Instant::now() || !db.device_exists(&s.device) {
            self.sessions.lock().unwrap().remove(token);
            return None;
        }
        Some(s)
    }

    pub fn new_challenge(&self, device_id: String) -> String {
        let nonce = B64.encode(random::<[u8; 32]>());
        let now = Instant::now();
        let mut m = self.challenges.lock().unwrap();
        // ponytail: O(n) scan per challenge, n <= 10 000. Use an ordered queue if this shows up in profiles.
        m.retain(|_, (_, exp)| *exp > now);
        if m.len() >= MAX_CHALLENGES
            && let Some(oldest) = m
                .iter()
                .min_by_key(|(_, (_, exp))| *exp)
                .map(|(k, _)| k.clone())
        {
            m.remove(&oldest);
        }
        m.insert(nonce.clone(), (device_id, now + CHALLENGE_TTL));
        nonce
    }

    fn check_device_key(
        &self,
        db: &Db,
        device_id: &str,
        nonce: &str,
        sig: &str,
    ) -> Result<(), &'static str> {
        let entry = self.challenges.lock().unwrap().remove(nonce);
        let Some((dev, exp)) = entry else {
            return Err("nonce_reuse");
        };
        if exp <= Instant::now() || dev != device_id {
            return Err("auth_fail");
        }
        let Some(vk) = db.device_pubkey(device_id).and_then(|p| parse_pubkey(&p)) else {
            return Err("auth_fail");
        };
        let (Ok(nonce), Ok(sig)) = (B64.decode(nonce), B64.decode(sig)) else {
            return Err("auth_fail");
        };
        let Ok(sig) = Signature::from_slice(&sig) else {
            return Err("auth_fail");
        };
        vk.verify(&signed_message(device_id, &nonce), &sig)
            .map_err(|_| "auth_fail")
    }
}

pub fn authed(state: &AppState, headers: &HeaderMap) -> Result<Session, StatusCode> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    state
        .auth
        .session(&state.db, token)
        .ok_or(StatusCode::UNAUTHORIZED)
}

type S = State<Arc<AppState>>;

pub async fn config(State(state): S) -> Json<AuthConfig> {
    let a = &state.auth;
    let mut methods = vec![];
    if a.device_key {
        methods.push("device_key".to_string());
    }
    if a.oidc.is_some() {
        methods.push("oidc".to_string());
    }
    let oidc = a.oidc.as_ref().map(|o| OidcInfo {
        client_id: o.cfg.client_id.clone(),
        issuer: o.cfg.issuer.clone(),
        scopes: o.cfg.scopes.clone(),
    });
    Json(AuthConfig { methods, oidc })
}

pub async fn challenge(State(state): S, Json(req): Json<ChallengeReq>) -> Response {
    if !state.auth.device_key {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(ChallengeResp {
        nonce: state.auth.new_challenge(req.device_id),
    })
    .into_response()
}

pub async fn login(State(state): S, Json(req): Json<LoginReq>) -> Response {
    let a = &state.auth;
    let ok = match req {
        LoginReq::DeviceKey {
            device_id,
            nonce,
            sig,
        } => {
            let r = if a.device_key {
                a.check_device_key(&state.db, &device_id, &nonce, &sig)
            } else {
                Err("auth_fail")
            };
            match r {
                Ok(()) => Some((device_id, "device_key")),
                Err(kind) => {
                    if state.db.device_exists(&device_id) {
                        state.audit(&device_id, kind, None, None, None);
                    }
                    None
                }
            }
        }
        LoginReq::Oidc {
            access_token,
            device_id,
            name,
        } => match &a.oidc {
            Some(o) if is_hex(&device_id, 32) && o.verify(&access_token).await.is_some() => {
                let id = format!("oidc:{device_id}");
                state.db.upsert_oidc_device(&id, &name, now_secs());
                Some((id, "oidc"))
            }
            _ => None,
        },
    };
    match ok {
        Some((device, method)) => {
            state.audit(&device, "auth_ok", None, None, None);
            let (session, expires) = a.issue(device, method);
            Json(LoginResp { expires, session }).into_response()
        }
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}
