use obsink_protocol::frames::AuditKind;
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

const JWKS_REFETCH: Duration = Duration::from_secs(60);
const ISSUER_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_SESSION_TTL_SECS: u64 = 3600;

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

fn url_error(url: &str, error: impl std::fmt::Display) -> String {
    format!("{url}: {error}")
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

async fn get_json(http: &reqwest::Client, url: &str) -> Result<Value, String> {
    let response = http
        .get(url)
        .send()
        .await
        .map_err(|error| url_error(url, error))?;
    if !response.status().is_success() {
        return Err(format!("{url}: status {}", response.status()));
    }
    response.json().await.map_err(|error| url_error(url, error))
}

async fn fetch_jwks(http: &reqwest::Client, url: &str) -> Result<JwkSet, String> {
    serde_json::from_value(get_json(http, url).await?).map_err(|error| url_error(url, error))
}

impl Oidc {
    async fn discover(config: OidcCfg) -> Result<Oidc, String> {
        let http = reqwest::Client::builder()
            .timeout(ISSUER_TIMEOUT)
            .build()
            .map_err(|error| error.to_string())?;
        let url = discovery_url(&config.issuer);
        let doc = get_json(&http, &url).await?;
        let jwks_uri = doc["jwks_uri"]
            .as_str()
            .ok_or("discovery document has no jwks_uri")?
            .to_string();
        let jwks = fetch_jwks(&http, &jwks_uri).await?;
        Ok(Oidc {
            cfg: config,
            jwks_uri,
            jwks: RwLock::new(jwks),
            last_refetch: Mutex::new(None),
            http,
        })
    }

    fn find(&self, kid: Option<&str>) -> Option<jsonwebtoken::jwk::Jwk> {
        let set = self.jwks.read().unwrap();
        match kid {
            Some(key_id) => set.find(key_id).cloned(),
            None if set.keys.len() == 1 => set.keys.first().cloned(),
            None => None,
        }
    }

    async fn refetch(&self) {
        {
            let mut last = self.last_refetch.lock().unwrap();
            if last.is_some_and(|time| time.elapsed() < JWKS_REFETCH) {
                return;
            }
            *last = Some(Instant::now());
        }
        match fetch_jwks(&self.http, &self.jwks_uri).await {
            Ok(set) => *self.jwks.write().unwrap() = set,
            Err(error) => eprintln!("jwks refetch failed: {error}"),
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
        let decoding_key = DecodingKey::from_jwk(&jwk).ok()?;
        let mut validation = Validation::new(header.alg);
        validation.leeway = 60;
        validation.validate_nbf = true;
        validation.set_issuer(&[&self.cfg.issuer]);
        validation.set_audience(&[&self.cfg.audience]);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        let data = jsonwebtoken::decode::<Claims>(token, &decoding_key, &validation).ok()?;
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
        let device_key = env("OBSINK_AUTH_DEVICE_KEY").is_none_or(|value| value != "false" && value != "0");
        let ttl = Duration::from_secs(crate::env_num("OBSINK_SESSION_TTL_SECS", DEFAULT_SESSION_TTL_SECS).max(1));
        let oidc = match env("OBSINK_OIDC_ISSUER") {
            None => None,
            Some(issuer) => {
                let client_id =
                    env("OBSINK_OIDC_CLIENT_ID").ok_or("OBSINK_OIDC_CLIENT_ID is not set")?;
                let allowed_subs: HashSet<String> = env("OBSINK_OIDC_ALLOWED_SUBS")
                    .unwrap_or_default()
                    .split(',')
                    .map(|subject| subject.trim().to_string())
                    .filter(|subject| !subject.is_empty())
                    .collect();
                if allowed_subs.is_empty() {
                    return Err("OIDC is enabled but OBSINK_OIDC_ALLOWED_SUBS is empty. Any IdP user could log in.".into());
                }
                let config = OidcCfg {
                    audience: env("OBSINK_OIDC_AUDIENCE").unwrap_or_else(|| client_id.clone()),
                    scopes: env("OBSINK_OIDC_SCOPES")
                        .unwrap_or_else(|| "openid offline_access".into()),
                    issuer,
                    client_id,
                    allowed_subs,
                };
                Some(Oidc::discover(config).await?)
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
        let mut guard = self.sessions.lock().unwrap();
        guard.retain(|_, session| session.deadline > now);
        guard.insert(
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
        let stored = self.sessions.lock().unwrap().get(token).cloned()?;
        if stored.deadline <= Instant::now() || !db.device_exists(&stored.device) {
            self.sessions.lock().unwrap().remove(token);
            return None;
        }
        Some(stored)
    }

    pub fn new_challenge(&self, device_id: String, max: usize, ttl: Duration) -> String {
        let nonce = B64.encode(random::<[u8; 32]>());
        let now = Instant::now();
        let mut guard = self.challenges.lock().unwrap();
        // ponytail: O(n) scan per challenge, n <= max_challenges. Use an ordered queue if this shows up in profiles.
        guard.retain(|_, (_, exp)| *exp > now);
        if guard.len() >= max
            && let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, (_, exp))| *exp)
                .map(|(oldest_nonce, _)| oldest_nonce.clone())
        {
            guard.remove(&oldest);
        }
        guard.insert(nonce.clone(), (device_id, now + ttl));
        nonce
    }

    fn check_device_key(
        &self,
        db: &Db,
        device_id: &str,
        nonce: &str,
        sig: &str,
    ) -> Result<(), AuditKind> {
        let entry = self.challenges.lock().unwrap().remove(nonce);
        let Some((dev, exp)) = entry else {
            return Err(AuditKind::NonceReuse);
        };
        if exp <= Instant::now() || dev != device_id {
            return Err(AuditKind::AuthFail);
        }
        let Some(verify_key) = db.device_pubkey(device_id).and_then(|path| parse_pubkey(&path)) else {
            return Err(AuditKind::AuthFail);
        };
        let (Ok(nonce), Ok(sig)) = (B64.decode(nonce), B64.decode(sig)) else {
            return Err(AuditKind::AuthFail);
        };
        let Ok(sig) = Signature::from_slice(&sig) else {
            return Err(AuditKind::AuthFail);
        };
        verify_key.verify(&signed_message(device_id, &nonce), &sig)
            .map_err(|_| AuditKind::AuthFail)
    }
}

pub fn authed(app_state: &AppState, headers: &HeaderMap) -> Result<Session, StatusCode> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    app_state
        .auth
        .session(&app_state.db, token)
        .ok_or(StatusCode::UNAUTHORIZED)
}

type Shared = State<Arc<AppState>>;

pub async fn config(State(app_state): Shared) -> Json<AuthConfig> {
    let provider = &app_state.auth;
    let mut methods = vec![];
    if provider.device_key {
        methods.push("device_key".to_string());
    }
    if provider.oidc.is_some() {
        methods.push("oidc".to_string());
    }
    let oidc = provider.oidc.as_ref().map(|oidc_conf| OidcInfo {
        client_id: oidc_conf.cfg.client_id.clone(),
        issuer: oidc_conf.cfg.issuer.clone(),
        scopes: oidc_conf.cfg.scopes.clone(),
    });
    Json(AuthConfig { methods, oidc })
}

pub async fn challenge(State(app_state): Shared, Json(req): Json<ChallengeReq>) -> Response {
    if !app_state.auth.device_key {
        return StatusCode::NOT_FOUND.into_response();
    }
    let ttl = Duration::from_secs(app_state.cfg.challenge_ttl_secs);
    Json(ChallengeResp {
        nonce: app_state.auth.new_challenge(req.device_id, app_state.cfg.max_challenges, ttl),
    })
    .into_response()
}

pub async fn login(State(app_state): Shared, Json(req): Json<LoginReq>) -> Response {
    let provider = &app_state.auth;
    let ok = match req {
        LoginReq::DeviceKey {
            device_id,
            nonce,
            sig,
        } => {
            let verdict = if provider.device_key {
                provider.check_device_key(&app_state.db, &device_id, &nonce, &sig)
            } else {
                Err(AuditKind::AuthFail)
            };
            match verdict {
                Ok(()) => Some((device_id, "device_key")),
                Err(kind) => {
                    if app_state.db.device_exists(&device_id) {
                        app_state.audit(&device_id, kind, None, None, None);
                    }
                    None
                }
            }
        }
        LoginReq::Oidc {
            access_token,
            device_id,
            name,
        } => match &provider.oidc {
            Some(oidc_auth) if is_hex(&device_id, 32) && oidc_auth.verify(&access_token).await.is_some() => {
                let id = format!("oidc:{device_id}");
                app_state.db.upsert_oidc_device(&id, &name, now_secs());
                Some((id, "oidc"))
            }
            _ => None,
        },
    };
    match ok {
        Some((device, method)) => {
            app_state.audit(&device, AuditKind::AuthOk, None, None, None);
            let (session, expires) = provider.issue(device, method);
            Json(LoginResp { expires, session }).into_response()
        }
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}
