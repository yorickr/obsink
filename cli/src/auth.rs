//! Login: device key (P-256 challenge signature) or OIDC (refresh token to access token).
//! Both end in a short-lived server session.
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use obsink_protocol::auth::{discovery_url, sign};
use obsink_protocol::http::{ChallengeReq, ChallengeResp, LoginReq, LoginResp};
use obsink_protocol::routes;
use obsink_protocol::time::now_secs;
use p256::ecdsa::SigningKey;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::config::{Config, DEVICE_KEY, OidcCfg, Pairing, REFRESH_TOKEN};
use crate::engine::Fatal;
use crate::transport::{b64d, b64e};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// A new session starts this long before the old one ends.
const REFRESH_LEAD_SECS: u64 = 60;
const DEVICE_POLL_SECS: u64 = 5;
const DEVICE_CODE_TTL_SECS: u64 = 600;
const CALLBACK_WAIT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone)]
pub struct Session {
    pub token: String,
    pub expires: i64,
    /// Time to get a new session: about 60 s before expiry.
    pub refresh_at: tokio::time::Instant,
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("obsink")
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .expect("http client")
}

fn relogin<T>(message: &str) -> Result<T> {
    Err(Fatal {
        code: 2,
        msg: message.to_string(),
    }
    .into())
}

/// `POST /auth/login`. A 401 is fatal: the device must pair or log in again.
pub async fn server_login(http: &reqwest::Client, server: &str, body: LoginReq) -> Result<Session> {
    let response = http
        .post(format!("{server}{}", routes::AUTH_LOGIN))
        .json(&body)
        .send()
        .await?;
    if response.status() == 401 {
        return relogin("the server refused the login. Pair or log in again.");
    }
    if !response.status().is_success() {
        bail!("login failed ({})", response.status());
    }
    let LoginResp {
        session: token,
        expires,
    } = response.json().await?;
    let left = (expires - now_secs()).max(1) as u64;
    let refresh_in = left - (left / 2).min(REFRESH_LEAD_SECS);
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
    pub fn load(config: &Config) -> Result<Arc<Auth>> {
        Ok(Arc::new(Auth {
            cfg: Config::new(Some(config.dir.clone())),
            pairing: config.pairing()?,
            http: http_client(),
            cache: tokio::sync::Mutex::new(None),
        }))
    }

    /// Returns the cached session, or logs in when it is near its end.
    pub async fn session(&self) -> Result<Session> {
        let mut client = self.cache.lock().await;
        if let Some(cached) = client.as_ref()
            && tokio::time::Instant::now() < cached.refresh_at
        {
            return Ok(cached.clone());
        }
        let cached = self.login().await?;
        *client = Some(cached.clone());
        Ok(cached)
    }

    /// Always logs in again.
    pub async fn fresh(&self) -> Result<Session> {
        let mut client = self.cache.lock().await;
        let session = self.login().await?;
        *client = Some(session.clone());
        Ok(session)
    }

    async fn login(&self) -> Result<Session> {
        let path = &self.pairing;
        let body = match &path.oidc {
            None => {
                let Some(hexkey) = self.cfg.secret(DEVICE_KEY) else {
                    return relogin("no device key. Run `obsink pair` first.");
                };
                let signing_key = SigningKey::from_slice(&hex::decode(hexkey)?)
                    .map_err(|_| anyhow!("stored device key is damaged"))?;
                let response = self
                    .http
                    .post(format!("{}{}", path.server, routes::AUTH_CHALLENGE))
                    .json(&ChallengeReq {
                        device_id: path.device_id.clone(),
                    })
                    .send()
                    .await?;
                if !response.status().is_success() {
                    bail!("challenge failed ({})", response.status());
                }
                let nonce = b64d(&response.json::<ChallengeResp>().await?.nonce)?;
                LoginReq::DeviceKey {
                    device_id: path.device_id.clone(),
                    nonce: b64e(&nonce),
                    sig: sign(&signing_key, &path.device_id, &nonce),
                }
            }
            Some(refresh_token) => {
                let access = self.refresh(refresh_token).await?;
                LoginReq::Oidc {
                    access_token: access,
                    device_id: path.device_id.clone(),
                    name: path.device_name.clone(),
                }
            }
        };
        server_login(&self.http, &path.server, body).await
    }

    /// Trades the stored refresh token for a new access token. Keeps a rotated refresh token.
    async fn refresh(&self, oidc: &OidcCfg) -> Result<String> {
        let Some(runtime) = self.cfg.secret(REFRESH_TOKEN) else {
            return relogin("no refresh token. Run `obsink login` again.");
        };
        let response = self
            .http
            .post(&oidc.token_endpoint)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", runtime.as_str()),
                ("client_id", oidc.client_id.as_str()),
            ])
            .send()
            .await?;
        if response.status().is_client_error() {
            return relogin(
                "the identity provider refused the refresh token. Run `obsink login` again.",
            );
        }
        if !response.status().is_success() {
            bail!("token refresh failed ({})", response.status());
        }
        let tokens: TokenResp = response.json().await?;
        if let Some(new) = tokens.refresh_token.filter(|n| *n != runtime) {
            self.cfg.store_secret(REFRESH_TOKEN, &new)?;
        }
        Ok(tokens.access_token)
    }
}

// ---------- obsink login ----------

async fn get_json(http: &reqwest::Client, url: &str) -> Result<Value> {
    let response = http.get(url).send().await?;
    if !response.status().is_success() {
        bail!("{url}: {}", response.status());
    }
    Ok(response.json().await?)
}

async fn token_request(
    http: &reqwest::Client,
    endpoint: &str,
    form: &[(&str, &str)],
) -> Result<std::result::Result<TokenResp, String>> {
    let response = http.post(endpoint).form(form).send().await?;
    if response.status().is_success() {
        return Ok(Ok(response.json().await?));
    }
    let body: Value = response.json().await.unwrap_or(Value::Null);
    Ok(Err(body["error"]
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
    let doc = get_json(http, &discovery_url(issuer))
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
    let config = OidcCfg {
        issuer: issuer.to_string(),
        client_id: client_id.to_string(),
        token_endpoint,
    };
    Ok((config, tokens))
}

async fn device_grant(
    http: &reqwest::Client,
    endpoint: &str,
    token_endpoint: &str,
    client_id: &str,
    scopes: &str,
) -> Result<TokenResp> {
    let response = http
        .post(endpoint)
        .form(&[("client_id", client_id), ("scope", scopes)])
        .send()
        .await?;
    if !response.status().is_success() {
        bail!("device authorization failed ({})", response.status());
    }
    let doc: Value = response.json().await?;
    let device_code = doc["device_code"]
        .as_str()
        .ok_or_else(|| anyhow!("IdP sent no device_code"))?;
    let uri = doc["verification_uri"]
        .as_str()
        .or(doc["verification_url"].as_str())
        .unwrap_or("");
    eprintln!(
        "Open {uri} and enter the code {}",
        doc["user_code"].as_str().unwrap_or("")
    );
    if let Some(full) = doc["verification_uri_complete"].as_str() {
        eprintln!("Or open {full}");
    }
    let mut interval = doc["interval"].as_u64().unwrap_or(DEVICE_POLL_SECS);
    let deadline =
        tokio::time::Instant::now() + Duration::from_secs(doc["expires_in"].as_u64().unwrap_or(DEVICE_CODE_TTL_SECS));
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let form = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("device_code", device_code),
            ("client_id", client_id),
        ];
        match token_request(http, token_endpoint, &form).await? {
            Ok(token) => return Ok(token),
            Err(error) if error == "authorization_pending" => {}
            Err(error) if error == "slow_down" => interval += 5,
            Err(error) => bail!("login failed: {error}"),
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

async fn await_callback(listener: &tokio::net::TcpListener, oauth_state: &str) -> Result<String> {
    loop {
        let (mut sock, _) = listener.accept().await?;
        let mut buf = vec![0u8; 8192];
        let mut filled = 0;
        while filled < buf.len() && !buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
            match sock.read(&mut buf[filled..]).await? {
                0 => break,
                key => filled += key,
            }
        }
        let head = String::from_utf8_lossy(&buf[..filled]).to_string();
        let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
        let user = reqwest::Url::parse(&format!("http://127.0.0.1{target}"))?;
        if user.path() != "/callback" {
            let _ = sock
                .write_all(b"HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n")
                .await;
            continue;
        }
        let query: std::collections::HashMap<_, _> = user.query_pairs().into_owned().collect();
        let _ = sock
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nLogin done. You can close this window.\n")
            .await;
        if query.get("state").map(String::as_str) != Some(oauth_state) {
            bail!("login failed: the state does not match");
        }
        if let Some(error) = query.get("error") {
            bail!("login failed: {error}");
        }
        return query
            .get("code")
            .cloned()
            .ok_or_else(|| anyhow!("login failed: no code"));
    }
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
    let oauth_state = hex::encode(rand::random::<[u8; 16]>());
    let url = reqwest::Url::parse_with_params(
        auth_endpoint,
        &[
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", &redirect),
            ("scope", scopes),
            ("state", &oauth_state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ],
    )?;
    eprintln!("Open this URL to log in:\n{url}");
    open_browser(url.as_str());
    let code = tokio::time::timeout(CALLBACK_WAIT, await_callback(&listener, &oauth_state))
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
        .map_err(|error| anyhow!("code exchange failed: {error}"))
}
