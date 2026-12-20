# Login

**Summary:** A device logs in with a device key or with OIDC and gets a short-lived session. You enter the passphrase once per device. The passphrase never goes to the server.

Why two methods: see [decision 4](../adr/0004-two-login-methods-oidc-and-device-key.md).

A device logs in with one of two methods. The server keeps sessions in memory only. All routes except the health check, the login settings, pairing, the login challenge and login accept only a session.

Pairing or OIDC login happens once per device. Session login happens each time the engine starts. Session renewal happens while the connection is open.

## 0. Read the login methods

The settings tab asks the server for its login methods after you change the server URL. It then shows "Pair with code", "Log in with <IdP host>", or both.

## 1a. Pair the device (method device key)

```mermaid
sequenceDiagram
    participant P as Plugin
    participant S as Server
    P->>P: make a P-256 key (not extractable)
    P->>S: pair {code, name, public key}
    alt code not valid
        S-->>P: 403
    else code valid (works once)
        S->>S: add device
        S-->>P: device ID
        P->>P: keep the key and the device ID
    end
```

- The private key never leaves the device. The server stores only the public key.
- CLI: the private key goes to the OS keyring, or to a file with mode `0600`.

## 1b. Log in at the IdP (method OIDC)

```mermaid
sequenceDiagram
    participant P as Plugin
    participant B as Browser
    participant I as IdP
    P->>B: open the login page (PKCE challenge)
    B->>I: you log in
    I-->>B: redirect to Obsidian with a code
    B->>P: code and state
    alt state does not match
        P->>P: reject
    else state matches
        P->>I: exchange code and verifier for tokens
        I-->>P: access token and refresh token
        P->>P: keep the refresh token
    end
```

- The access token stays in memory. The refresh token is in the local storage of Obsidian, not in the plugin settings file.
- CLI: it uses the device grant when the IdP has one. Else it uses PKCE with a loopback redirect.

## 1c. Get a session

```mermaid
sequenceDiagram
    participant A as device
    participant I as IdP
    participant S as server
    alt device key
        A->>S: ask for a challenge {device ID}
        S-->>A: nonce (also for an unknown ID)
        A->>S: log in {device ID, nonce, signature}
    else OIDC
        A->>I: refresh token
        I-->>A: access token
        A->>S: log in {access token, device ID, name}
    end
    alt any check fails
        S-->>A: 401 (same body for every failure)
    else ok
        S-->>A: session and expiry
    end
```

- The nonce expires after `OBSINK_CHALLENGE_TTL_SECS`. The server removes it before it checks the signature.
- For OIDC the server checks the JWT signature, issuer, audience, expiry, and that the `sub` is in the allowlist. It refuses a revoked device.
- An unknown signing key makes the server fetch the key list again, at most once per minute.
- If the IdP refuses the refresh token, the status is "error: log in again". Press the login button in the settings.

## 2. Unlock with the passphrase

```mermaid
sequenceDiagram
    participant P as device
    participant S as server
    P->>S: read vault info
    S-->>P: initialized?, salt, KDF, key check
    alt first device
        P->>P: make a salt, make the key from the passphrase
        P->>S: store salt, KDF and key check
        Note over P,S: if another device was first, unlock again as a later device
    else later device
        P->>P: make the key, decrypt the key check
        Note over P: failure: "wrong passphrase"
    end
    P->>P: keep the key on this device
```

- A device that has a stored vault pin refuses to create a new vault, and refuses a vault whose salt or key check changed.
- The passphrase never goes to the server.
- Two subkeys come from the master key: one for content, one for path keys.

## 3. Start the engine and connect

1. The device checks that it has a device login, the key and the server URL.
2. It loads its stored state.
3. It gets a session and opens the connection. It sends the session.
4. If the session is bad, or no login message arrives in 10 seconds, the server closes the connection. The device gets a new session and retries, with a wait of 500 ms up to 30 s. After 3 closes before ready, the status is "error".
5. The server answers "ready" with the revision and the epoch. The device sends a ping every 20 seconds. The connection is dead after 50 seconds without an answer.
6. The device starts a resync.

## 4. Renew the session

About 60 seconds before the session ends, the device logs in again and sends the new session on the open connection. If the device and the method are the same and the session is valid, the connection stays open with no resync. Otherwise the server closes it. The server also closes the connection when a session ends without renewal, or when the device is revoked.

## Resync

```mermaid
flowchart TD
    A[ready] --> A2["new epoch, or revision too low: reset the index revision, queue local deletes"]
    A2 --> B[pull the index]
    B --> C[apply entries, decrypt paths]
    C --> C2[queue files that the index lacks]
    C2 --> D[send pending index entries]
    D --> E[upload pending blobs]
    E --> F[scan the vault]
    F --> G[push each dirty doc]
    G --> H[pull all docs, 24 at a time]
    H --> J[download missing blobs, one at a time]
```
