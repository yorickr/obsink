//! Login: device key (P-256 challenge signature) or OIDC (refresh token to access token).
//! Both end in a short-lived server session.
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::config::{Config, DEVICE_KEY, OidcCfg, Pairing, REFRESH_TOKEN};
use crate::engine::Fatal;
use crate::transport::{b64d, b64e};

#[derive(Debug, Clone)]
pub struct Session {
    pub token: String,
    pub expires: i64,
    /// Time to get a new session: about 60 s before expiry.
    pub refresh_at: tokio::time::Instant,
}

/// "obsync-auth-v1" || 0x00 || device_id || 0x00 || nonce
pub fn signed_message(device_id: &str, nonce: &[u8]) -> Vec<u8> {
    [
        b"obsync-auth-v1\0".as_slice(),
        device_id.as_bytes(),
        b"\0",
        nonce,
    ]
    .concat()
}

pub fn new_device_key() -> SigningKey {
    loop {
        if let Ok(k) = SigningKey::from_slice(&rand::random::<[u8; 32]>()) {
            return k;
        }
    }
}

/// Uncompressed SEC1 point, base64.
pub fn pubkey_b64(k: &SigningKey) -> String {
    b64e(&k.verifying_key().to_sec1_bytes())
}

pub fn sign(k: &SigningKey, device_id: &str, nonce: &[u8]) -> String {
    let sig: Signature = k.sign(&signed_message(device_id, nonce));
    b64e(&sig.to_bytes())
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("obsync")
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("http client")
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn relogin<T>(msg: &str) -> Result<T> {
    Err(Fatal {
        code: 2,
        msg: msg.to_string(),
    }
    .into())
}

/// `POST /auth/login`. A 401 is fatal: the device must pair or log in again.
pub async fn server_login(http: &reqwest::Client, server: &str, body: Value) -> Result<Session> {
    let r = http
        .post(format!("{server}/auth/login"))
        .json(&body)
        .send()
        .await?;
    if r.status() == 401 {
        return relogin("the server refused the login. Pair or log in again.");
    }
    if !r.status().is_success() {
        bail!("login failed ({})", r.status());
    }
    let v: Value = r.json().await?;
    let token = v["session"]
        .as_str()
        .ok_or_else(|| anyhow!("login reply has no session"))?
        .to_string();
    let expires = v["expires"].as_i64().unwrap_or(0);
    let left = (expires - now()).max(1) as u64;
    let refresh_in = left - (left / 2).min(60);
    Ok(Session {
        token,
        expires,
        refresh_at: tokio::time::Instant::now() + Duration::from_secs(refresh_in),
    })
}

#[derive(Deserialize)]
pub struct TokenResp {
    pub access_token: String,
    pub refresh_token: Option<String>,
}

pub struct Auth {
    cfg: Config,
    pub pairing: Pairing,
    http: reqwest::Client,
    cache: tokio::sync::Mutex<Option<Session>>,
}

impl Auth {
    pub fn load(cfg: &Config) -> Result<Arc<Auth>> {
        Ok(Arc::new(Auth {
            cfg: Config::new(Some(cfg.dir.clone())),
            pairing: cfg.pairing()?,
            http: http_client(),
            cache: tokio::sync::Mutex::new(None),
        }))
    }

    /// Returns the cached session, or logs in when it is near its end.
    pub async fn session(&self) -> Result<Session> {
        let mut c = self.cache.lock().await;
        if let Some(s) = c.as_ref()
            && tokio::time::Instant::now() < s.refresh_at
        {
            return Ok(s.clone());
        }
        let s = self.login().await?;
        *c = Some(s.clone());
        Ok(s)
    }

    /// Always logs in again.
    pub async fn fresh(&self) -> Result<Session> {
        let mut c = self.cache.lock().await;
        let s = self.login().await?;
        *c = Some(s.clone());
        Ok(s)
    }

    async fn login(&self) -> Result<Session> {
        let p = &self.pairing;
        let body = match &p.oidc {
            None => {
                let Some(hexkey) = self.cfg.secret(DEVICE_KEY) else {
                    return relogin("no device key. Run `obsync pair` first.");
                };
                let key = SigningKey::from_slice(&hex::decode(hexkey)?)
                    .map_err(|_| anyhow!("stored device key is damaged"))?;
                let r = self
                    .http
                    .post(format!("{}/auth/challenge", p.server))
                    .json(&json!({"device_id": p.device_id}))
                    .send()
                    .await?;
                if !r.status().is_success() {
                    bail!("challenge failed ({})", r.status());
                }
                let nonce = r.json::<Value>().await?["nonce"]
                    .as_str()
                    .map(b64d)
                    .ok_or_else(|| anyhow!("challenge reply has no nonce"))??;
                json!({"method": "device_key", "device_id": p.device_id, "nonce": b64e(&nonce),
                    "sig": sign(&key, &p.device_id, &nonce)})
            }
            Some(o) => {
                let access = self.refresh(o).await?;
                json!({"method": "oidc", "access_token": access, "device_id": p.device_id, "name": p.device_name})
            }
        };
        server_login(&self.http, &p.server, body).await
    }

    /// Trades the stored refresh token for a new access token. Keeps a rotated refresh token.
    async fn refresh(&self, o: &OidcCfg) -> Result<String> {
        let Some(rt) = self.cfg.secret(REFRESH_TOKEN) else {
            return relogin("no refresh token. Run `obsync login` again.");
        };
        let r = self
            .http
            .post(&o.token_endpoint)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", rt.as_str()),
                ("client_id", o.client_id.as_str()),
            ])
            .send()
            .await?;
        if r.status().is_client_error() {
            return relogin(
                "the identity provider refused the refresh token. Run `obsync login` again.",
            );
        }
        if !r.status().is_success() {
            bail!("token refresh failed ({})", r.status());
        }
        let t: TokenResp = r.json().await?;
        if let Some(new) = t.refresh_token.filter(|n| *n != rt) {
            self.cfg.store_secret(REFRESH_TOKEN, &new)?;
        }
        Ok(t.access_token)
    }
}

// ---------- obsync login ----------

async fn get_json(http: &reqwest::Client, url: &str) -> Result<Value> {
    let r = http.get(url).send().await?;
    if !r.status().is_success() {
        bail!("{url}: {}", r.status());
    }
    Ok(r.json().await?)
}

async fn token_request(
    http: &reqwest::Client,
    endpoint: &str,
    form: &[(&str, &str)],
) -> Result<std::result::Result<TokenResp, String>> {
    let r = http.post(endpoint).form(form).send().await?;
    if r.status().is_success() {
        return Ok(Ok(r.json().await?));
    }
    let v: Value = r.json().await.unwrap_or(Value::Null);
    Ok(Err(v["error"]
        .as_str()
        .unwrap_or("unknown error")
        .to_string()))
}

/// Runs the device grant (RFC 8628) when the IdP has it, else authorization code with PKCE
/// and a loopback redirect. Returns the IdP settings and the tokens.
pub async fn idp_login(
    http: &reqwest::Client,
    issuer: &str,
    client_id: &str,
    scopes: &str,
) -> Result<(OidcCfg, TokenResp)> {
    let doc = get_json(
        http,
        &format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ),
    )
    .await
    .context("cannot read the IdP discovery document")?;
    let token_endpoint = doc["token_endpoint"]
        .as_str()
        .ok_or_else(|| anyhow!("IdP has no token_endpoint"))?
        .to_string();
    let tokens = match doc["device_authorization_endpoint"].as_str() {
        Some(dev) => device_grant(http, dev, &token_endpoint, client_id, scopes).await?,
        None => {
            let auth = doc["authorization_endpoint"]
                .as_str()
                .ok_or_else(|| anyhow!("IdP has no authorization_endpoint"))?;
            pkce_loopback(http, auth, &token_endpoint, client_id, scopes).await?
        }
    };
    let cfg = OidcCfg {
        issuer: issuer.to_string(),
        client_id: client_id.to_string(),
        token_endpoint,
    };
    Ok((cfg, tokens))
}

async fn device_grant(
    http: &reqwest::Client,
    endpoint: &str,
    token_endpoint: &str,
    client_id: &str,
    scopes: &str,
) -> Result<TokenResp> {
    let r = http
        .post(endpoint)
        .form(&[("client_id", client_id), ("scope", scopes)])
        .send()
        .await?;
    if !r.status().is_success() {
        bail!("device authorization failed ({})", r.status());
    }
    let d: Value = r.json().await?;
    let device_code = d["device_code"]
        .as_str()
        .ok_or_else(|| anyhow!("IdP sent no device_code"))?;
    let uri = d["verification_uri"]
        .as_str()
        .or(d["verification_url"].as_str())
        .unwrap_or("");
    eprintln!(
        "Open {uri} and enter the code {}",
        d["user_code"].as_str().unwrap_or("")
    );
    if let Some(full) = d["verification_uri_complete"].as_str() {
        eprintln!("Or open {full}");
    }
    let mut interval = d["interval"].as_u64().unwrap_or(5);
    let deadline =
        tokio::time::Instant::now() + Duration::from_secs(d["expires_in"].as_u64().unwrap_or(600));
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let form = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("device_code", device_code),
            ("client_id", client_id),
        ];
        match token_request(http, token_endpoint, &form).await? {
            Ok(t) => return Ok(t),
            Err(e) if e == "authorization_pending" => {}
            Err(e) if e == "slow_down" => interval += 5,
            Err(e) => bail!("login failed: {e}"),
        }
    }
    bail!("login timed out")
}

fn open_browser(url: &str) {
    let cmd = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(windows) {
        "explorer"
    } else {
        "xdg-open"
    };
    let _ = std::process::Command::new(cmd)
        .arg(url)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

async fn pkce_loopback(
    http: &reqwest::Client,
    auth_endpoint: &str,
    token_endpoint: &str,
    client_id: &str,
    scopes: &str,
) -> Result<TokenResp> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let verifier = B64U.encode(rand::random::<[u8; 32]>());
    let challenge = B64U.encode(Sha256::digest(verifier.as_bytes()));
    let state = hex::encode(rand::random::<[u8; 16]>());
    let url = reqwest::Url::parse_with_params(
        auth_endpoint,
        &[
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", &redirect),
            ("scope", scopes),
            ("state", &state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ],
    )?;
    eprintln!("Open this URL to log in:\n{url}");
    open_browser(url.as_str());
    let code = tokio::time::timeout(Duration::from_secs(600), async {
        loop {
            let (mut sock, _) = listener.accept().await?;
            let mut buf = vec![0u8; 8192];
            let mut n = 0;
            while n < buf.len() && !buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                match sock.read(&mut buf[n..]).await? {
                    0 => break,
                    k => n += k,
                }
            }
            let head = String::from_utf8_lossy(&buf[..n]).to_string();
            let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
            let u = reqwest::Url::parse(&format!("http://127.0.0.1{target}"))?;
            if u.path() != "/callback" {
                let _ = sock
                    .write_all(b"HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n")
                    .await;
                continue;
            }
            let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nLogin done. You can close this window.\n")
                .await;
            if q.get("state") != Some(&state) {
                bail!("login failed: the state does not match");
            }
            if let Some(e) = q.get("error") {
                bail!("login failed: {e}");
            }
            return q
                .get("code")
                .cloned()
                .ok_or_else(|| anyhow!("login failed: no code"));
        }
    })
    .await
    .map_err(|_| anyhow!("login timed out"))??;
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("client_id", client_id),
        ("code_verifier", verifier.as_str()),
    ];
    token_request(http, token_endpoint, &form)
        .await?
        .map_err(|e| anyhow!("code exchange failed: {e}"))
}
