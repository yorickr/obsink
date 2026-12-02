# Login flow

A device logs in with three steps. Step 1 and step 2 occur one time per device. Step 3 occurs each time the engine starts.

## 1. Pair the device

```mermaid
sequenceDiagram
    participant P as Plugin (settings tab)
    participant S as Server
    participant DB as SQLite
    P->>S: POST /pair {code, name} (no auth)
    S->>S: pair_fails >= 10? clear all codes, 429
    S->>DB: consume_pairing(sha256(code))
    alt code not valid
        S->>S: pair_fails += 1
        S-->>P: 403
    else code valid (one use only)
        S->>DB: add_device(id, name, sha256(token))
        S-->>P: {device_id, token}
        P->>P: saveLocalStorage("live-vault-sync:token", token)
    end
```

- `LiveVaultSync.pair` in `plugin/src/main.ts:107` and `Api.pair` in `plugin/src/http.ts:42` send the request.
- `pair` in `server/src/http.rs:31` handles it.
- The server keeps only `sha256(token)`.
- The token is in Obsidian local storage, not in `data.json`, so it does not sync to other devices.

## 2. Unlock with the passphrase

```mermaid
sequenceDiagram
    participant P as Plugin
    participant S as Server
    P->>S: GET /vault (Bearer token)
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
    M->>M: token, master key, server URL present?
    M->>E: new SyncEngine(codec, kv, ...)
    M->>E: start()
    E->>E: load index:, cur:, sv:, dirty:, pidx:, bs:, bup:, snap: from IndexedDB
    E->>T: start()
    T->>S: open WebSocket
    T->>S: {t:"auth", token}
    alt bad token or no auth frame in 10 s
        S-->>T: close
        T->>T: retry, backoff 500 ms to 30 s
        Note over T: 3 closes before ready: status "error"
    else token valid
        S->>S: subscribe connection to broadcast
        S-->>T: ready {rev}
        T->>T: ping every 20 s, dead after 50 s
        T->>E: onOpen, resync()
    end
```

- `startEngine` is in `plugin/src/main.ts:152`. `SyncEngine.start` is in `plugin/src/engine.ts:172`. `Transport.open` is in `plugin/src/transport.ts:69`. `run` is in `server/src/ws.rs:29`.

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
```

- `resync` is in `plugin/src/engine.ts:508`.
- Each reconnect starts a new `epoch`. A resync stops when its epoch is old.
