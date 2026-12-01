# Login flow

A device logs in with one of two methods. Each login gives a short-lived session. The server keeps sessions in memory only. All routes except `/health`, `/auth/config`, `/pair`, `/auth/challenge` and `/auth/login`, and the WebSocket, accept only a session.

Step 1 and step 2 occur one time per device. Step 3 occurs each time the engine starts. Step 4 occurs while the socket is open.

## 0. Read the login methods

```mermaid
sequenceDiagram
    participant P as Plugin (settings tab)
    participant S as Server
    P->>S: GET /auth/config
    S-->>P: {methods: ["device_key", "oidc"], oidc: {issuer, client_id, scopes} | null}
    P->>P: show "Pair with code" and/or "Log in with <issuer host>"
```

- `SyncSettingTab.loadConfig` in `plugin/src/main.ts` calls it after the server URL changes. `config` in `server/src/auth.rs` answers.

## 1a. Pair the device (method `device_key`)

```mermaid
sequenceDiagram
    participant P as Plugin (settings tab)
    participant S as Server
    participant DB as SQLite
    P->>P: generateKey(ECDSA P-256, extractable: false)
    P->>S: POST /pair {code, name, pubkey} (no auth)
    S->>S: pair_fails >= 10? clear all codes, 429
    S->>DB: consume_pairing(sha256(code))
    alt code not valid
        S->>S: pair_fails += 1
        S-->>P: 403
    else code valid (one use only)
        S->>DB: add_device(id, name, pubkey, "device_key")
        S-->>P: {device_id}
        P->>P: IndexedDB "live-vault-sync:<vaultId>" auth:key = CryptoKey
        P->>P: saveLocalStorage("live-vault-sync:device-id", device_id)
    end
```

- `LiveVaultSync.pair` in `plugin/src/main.ts:157` and `pairDevice` in `plugin/src/auth.ts:34` send the request. `pair` in `server/src/http.rs:24` handles it.
- The private key never leaves the device. The server stores only the public key.
- CLI: `pair` in `cli/src/commands.rs:127`. The private key goes to the OS keyring, or to `device.key` with mode `0600`.

## 1b. Log in at the IdP (method `oidc`)

```mermaid
sequenceDiagram
    participant P as Plugin
    participant B as Browser
    participant I as IdP
    P->>I: GET <issuer>/.well-known/openid-configuration
    P->>P: state, code_verifier = getRandomValues (memory only)
    P->>B: window.open(authorize URL, code_challenge = S256(code_verifier))
    B->>I: user logs in
    I-->>B: redirect obsidian://live-vault-sync/oauth?code&state
    B->>P: protocol handler
    alt state does not match
        P->>P: reject
    else state matches
        P->>I: POST token_endpoint {code, code_verifier} (requestUrl)
        I-->>P: {access_token, refresh_token}
        P->>P: saveLocalStorage refresh token, IdP settings, device_id (random 16 bytes)
    end
```

- `startOidcLogin` and `finishOidcLogin` in `plugin/src/main.ts:167`. `startCodeLogin` and `finishCodeLogin` in `plugin/src/auth.ts:137`.
- The access token stays in memory. The refresh token is in Obsidian local storage, not in `data.json`.
- CLI: `login` in `cli/src/commands.rs:150`. It uses the device grant (`device_grant`, `cli/src/auth.rs:280`) when the IdP has one. Else it uses PKCE with a loopback redirect (`pkce_loopback`, `cli/src/auth.rs:345`).

## 1c. Get a session

```mermaid
sequenceDiagram
    participant A as Auth (plugin or CLI)
    participant I as IdP
    participant S as Server
    participant DB as SQLite
    alt device_key
        A->>S: POST /auth/challenge {device_id}
        S->>S: nonce = 32 random bytes, valid 30 s, also for an unknown id
        S-->>A: {nonce}
        A->>A: sig = ECDSA-P256-SHA256("obsync-auth-v1" 0 device_id 0 nonce)
        A->>S: POST /auth/login {method: "device_key", device_id, nonce, sig}
        S->>S: remove nonce, then check expiry, device_id, signature against pubkey
    else oidc
        A->>I: POST token_endpoint {grant_type: refresh_token}
        I-->>A: {access_token, refresh_token?}
        A->>S: POST /auth/login {method: "oidc", access_token, device_id, name}
        S->>S: check JWT signature (JWKS), iss, aud, exp, nbf, sub allowlist
        S->>DB: upsert device "oidc:<device_id>"
    end
    alt any check fails
        S-->>A: 401 (same body for every failure)
    else ok
        S-->>A: {session, expires}
    end
```

- `Auth.session` in `plugin/src/auth.ts:62`, `Auth::session` in `cli/src/auth.rs`. `login` in `server/src/auth.rs:351`.
- An unknown `kid` makes the server fetch the JWKS again, at most one time per minute.
- If the IdP refuses the refresh token, the plugin status is "error: log in again" and the settings tab shows the login button.

## 2. Unlock with the passphrase

```mermaid
sequenceDiagram
    participant P as Plugin
    participant S as Server
    P->>S: GET /vault (Bearer session)
    S-->>P: {initialized, salt, kdf, key_check}
    alt not initialized (first device)
        P->>P: salt = random, kdf = Argon2id interactive limits
        P->>P: master = Argon2id(passphrase, salt, kdf)
        P->>P: key_check = seal("meta", "key_check", "obsidian-sync-key-check")
        P->>S: PUT /vault {salt, kdf, key_check}
        alt 409 (other device was first)
            P->>P: run unlock again (initialized path)
        else 204
            S-->>P: 204
        end
    else initialized
        P->>P: master = Argon2id(passphrase, salt, kdf)
        P->>P: open(key_check) == "obsidian-sync-key-check"?
        Note over P: decrypt fails: "wrong passphrase"
    end
    P->>P: saveLocalStorage("live-vault-sync:key", hex(master))
```

- `LiveVaultSync.unlock` is in `plugin/src/main.ts:113`.
- The passphrase never goes to the server.
- `SodiumCodec` (`plugin/src/crypto.ts:35`) derives two subkeys from the master key: id 1 is the content key, and id 2 is the path-key key.

## 3. Start the engine and connect

```mermaid
sequenceDiagram
    participant M as main.ts
    participant E as SyncEngine
    participant T as Transport
    participant S as Server /ws
    M->>M: device, master key, server URL present?
    M->>E: new SyncEngine(codec, kv, ...)
    M->>E: start()
    E->>E: load index:, cur:, sv:, dirty:, pidx:, bs:, bup:, snap: from IndexedDB
    E->>T: start()
    T->>T: session = Auth.session()
    T->>S: open WebSocket
    T->>S: {t:"auth", session}
    alt bad session or no auth frame in 10 s
        S-->>T: close
        T->>T: get a new session, retry, backoff 500 ms to 30 s
        Note over T: 3 closes before ready: status "error"
    else session valid
        S->>S: subscribe connection to broadcast
        S-->>T: ready {rev}
        T->>T: ping every 20 s, dead after 50 s
        T->>E: onOpen, resync()
    end
```

- `startEngine` is in `plugin/src/main.ts:232`. `Transport.open` is in `plugin/src/transport.ts:91`. `run` is in `server/src/ws.rs:36`.

## 4. Refresh the session on the open socket

```mermaid
sequenceDiagram
    participant T as Transport
    participant A as Auth
    participant S as Server
    Note over T: about 60 s before expires
    T->>A: session(fresh)
    A->>S: POST /auth/login (see 1c)
    S-->>A: {session, expires}
    T->>S: {t:"reauth", session}
    alt same device, session valid
        S-->>T: {t:"reauthed", expires}
        Note over S: connection stays open, no resync
    else other device or bad session
        S-->>T: close
    end
    Note over S: expiry without reauth, or device revoked: close
```

- `scheduleReauth` is in `plugin/src/transport.ts:144`. The CLI does the same in `run_connection` (`cli/src/transport.rs`).

### Resync

```mermaid
flowchart TD
    A[ready received] --> B["index_pull {after: indexRev}"]
    B --> C[apply entries, decrypt meta to get path]
    C --> D[send pending index_put]
    D --> E[upload pending blobs]
    E --> F[scan vault for new or changed files]
    F --> G["push encodeStateAsUpdate(doc, ackedSV) for each dirty doc"]
    G --> H["pull {doc, after: cursor} for all docs, 24 at a time"]
    H --> I[server sends snapshot?, update*, synced]
    I --> J[download missing blobs, one at a time]
```

- `resync` is in `plugin/src/engine.ts:510`.
- Each reconnect starts a new `epoch`. A resync stops when its epoch is old.
