import type { Http } from "./http";
import { b64dec, b64enc, toHex } from "./util";

/** The device must pair or log in again. Retrying does not help. */
export class LoginRequired extends Error {}

export interface AuthConfig {
  methods: ("device_key" | "oidc")[];
  oidc: { issuer: string; client_id: string; scopes: string } | null;
}

function url(base: string, p: string): string {
  return base.replace(/\/+$/, "") + p;
}

export async function getAuthConfig(http: Http, base: string): Promise<AuthConfig> {
  const r = await http.request("GET", url(base, "/auth/config"));
  if (r.status !== 200) throw new Error(`auth config request failed (${r.status})`);
  return r.json();
}

/** "obsync-auth-v1" || 0x00 || device_id || 0x00 || nonce */
export function signedMessage(deviceId: string, nonce: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(`obsync-auth-v1\0${deviceId}\0`);
  const out = new Uint8Array(head.length + nonce.length);
  out.set(head);
  out.set(nonce, head.length);
  return out;
}

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Makes a non-extractable P-256 key and pairs it with the server. */
export async function pairDevice(http: Http, base: string, code: string, name: string): Promise<{ deviceId: string; key: CryptoKey }> {
  const pair = await crypto.subtle.generateKey(ECDSA, false, ["sign"]);
  const pubkey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const r = await http.request("POST", url(base, "/pair"), { body: JSON.stringify({ code, name, pubkey: b64enc(pubkey) }) });
  if (r.status !== 200) throw new Error(`pairing failed (${r.status})`);
  return { deviceId: r.json().device_id, key: pair.privateKey };
}

/** Gets a short-lived server session. Logs in again about 60 s before it expires. */
export abstract class Auth {
  private cached: { session: string; refreshAt: number } | null = null;
  private pending: Promise<string> | null = null;

  constructor(protected http: Http, protected base: string) {}

  /** Time (ms) at which the session must be renewed. */
  get refreshAt(): number {
    return this.cached?.refreshAt ?? 0;
  }

  session(fresh = false): Promise<string> {
    if (!fresh && this.cached && Date.now() < this.cached.refreshAt) return Promise.resolve(this.cached.session);
    this.pending ??= this.login().finally(() => (this.pending = null));
    return this.pending;
  }

  protected abstract credentials(): Promise<Record<string, unknown>>;

  private async login(): Promise<string> {
    const body = await this.credentials();
    const r = await this.http.request("POST", url(this.base, "/auth/login"), { body: JSON.stringify(body) });
    if (r.status === 401) throw new LoginRequired("the server refused the login");
    if (r.status !== 200) throw new Error(`login failed (${r.status})`);
    const { session, expires } = r.json() as { session: string; expires: number };
    const left = Math.max(1, expires - Math.floor(Date.now() / 1000));
    this.cached = { session, refreshAt: Date.now() + (left - Math.min(60, left / 2)) * 1000 };
    return session;
  }
}

export class DeviceKeyAuth extends Auth {
  constructor(http: Http, base: string, private deviceId: string, private key: CryptoKey) {
    super(http, base);
  }

  protected async credentials(): Promise<Record<string, unknown>> {
    const r = await this.http.request("POST", url(this.base, "/auth/challenge"), { body: JSON.stringify({ device_id: this.deviceId }) });
    if (r.status !== 200) throw new Error(`challenge failed (${r.status})`);
    const nonce: string = r.json().nonce;
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.key, signedMessage(this.deviceId, b64dec(nonce)) as BufferSource);
    return { method: "device_key", device_id: this.deviceId, nonce, sig: b64enc(new Uint8Array(sig)) };
  }
}

// ---------- OpenID Connect ----------

export interface OidcClient {
  issuer: string;
  clientId: string;
  tokenEndpoint: string;
}

export interface TokenStore {
  get(): string | null;
  set(refreshToken: string): void;
}

const FORM = { "content-type": "application/x-www-form-urlencoded" };

async function tokenRequest(http: Http, endpoint: string, form: Record<string, string>): Promise<{ access_token: string; refresh_token?: string }> {
  const r = await http.request("POST", endpoint, { headers: FORM, body: new URLSearchParams(form).toString() });
  if (r.status >= 400 && r.status < 500) throw new LoginRequired(`token request failed (${r.status})`);
  if (r.status !== 200) throw new Error(`token request failed (${r.status})`);
  return r.json();
}

export class OidcAuth extends Auth {
  constructor(http: Http, base: string, private client: OidcClient, private deviceId: string, private name: string, private tokens: TokenStore) {
    super(http, base);
  }

  protected async credentials(): Promise<Record<string, unknown>> {
    const rt = this.tokens.get();
    if (!rt) throw new LoginRequired("no refresh token");
    const t = await tokenRequest(this.http, this.client.tokenEndpoint, { grant_type: "refresh_token", refresh_token: rt, client_id: this.client.clientId });
    if (t.refresh_token && t.refresh_token !== rt) this.tokens.set(t.refresh_token);
    return { method: "oidc", access_token: t.access_token, device_id: this.deviceId, name: this.name };
  }
}

function b64url(u8: Uint8Array): string {
  return b64enc(u8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface PkceRequest {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  client: OidcClient;
}

/** Builds the authorization code request with PKCE S256 (RFC 7636, RFC 8252). */
export async function startCodeLogin(http: Http, cfg: NonNullable<AuthConfig["oidc"]>, redirectUri: string): Promise<PkceRequest> {
  const r = await http.request("GET", url(cfg.issuer, "/.well-known/openid-configuration"));
  if (r.status !== 200) throw new Error(`IdP discovery failed (${r.status})`);
  const doc = r.json();
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.client_id,
    redirect_uri: redirectUri,
    scope: cfg.scopes,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const sep = String(doc.authorization_endpoint).includes("?") ? "&" : "?";
  return {
    url: `${doc.authorization_endpoint}${sep}${q}`,
    state,
    verifier,
    redirectUri,
    client: { issuer: cfg.issuer, clientId: cfg.client_id, tokenEndpoint: doc.token_endpoint },
  };
}

/** Checks `state` and trades the code for tokens. Returns the refresh token. */
export async function finishCodeLogin(http: Http, req: PkceRequest, params: { code?: string; state?: string; error?: string }): Promise<string> {
  if (params.state !== req.state) throw new Error("login failed: the state does not match");
  if (params.error || !params.code) throw new Error(`login failed: ${params.error ?? "no code"}`);
  const t = await tokenRequest(http, req.client.tokenEndpoint, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: req.redirectUri,
    client_id: req.client.clientId,
    code_verifier: req.verifier,
  });
  if (!t.refresh_token) throw new Error("the identity provider sent no refresh token. Allow the offline_access scope.");
  return t.refresh_token;
}
