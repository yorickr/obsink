# Sending one document

This file shows how a `.md` note goes from the device to the server. Canvas, data and config files use the same flow with a different Yjs model.

## Local event to engine

```mermaid
flowchart TD
    A[vault create / modify event] --> B{tagged self-write with same hash?}
    B -- yes --> Z[ignore]
    B -- no --> C[debounceLocal 150 ms]
    C --> D[localChanged]
    D --> E{classify path}
    E -- not synced --> Z
    E -- synced --> F{FileRec exists?}
    F -- no --> G[createLocal]
    F -- yes --> H[reconcile]
    O[open note in editor] --> P[CM6 binding writes to Y.Doc]
    P --> Q[onDocUpdate]
```

- `notifyModified` is in `plugin/src/engine.ts:747`. `localChanged` is in `plugin/src/engine.ts:806`.
- `reconcile` (`plugin/src/engine.ts:896`) compares the disk hash with `lastHash`. It applies the disk text to the Y.Doc with `applyFile`, then calls `pushDiff`.
- If the note is open in the editor, reconcile does nothing. The editor binding changes the Y.Doc directly.

## New note

```mermaid
sequenceDiagram
    participant E as SyncEngine
    participant Y as Y.Doc (y-indexeddb)
    participant S as Server
    participant DB as SQLite
    participant O as Other devices
    E->>E: file = random 128-bit id
    E->>E: pathKey = BLAKE2b(pathKeyKey, foldPath(path))
    E->>E: save FileRec {rev: 0}, cursor = 0
    E->>Y: applyFile(body Y.Text, fm Y.Map), origin LOCAL
    Y->>E: onDocUpdate: mark dirty (no push, rev is 0)
    E->>E: putIndex: mark pidx pending
    E->>S: index_put {file, type, path_key, meta: seal("meta", file, {path}), blob: null, deleted: false}
    S->>DB: type changed? path_key used by other live file?
    alt path_key used
        S-->>E: reject {reason: "path_conflict", file}
        E->>E: rename to "name (conflict DEVICE).md"
    else ok
        S->>DB: upsert files, rev = MAX(rev) + 1
        S-->>O: index_entry {entry}
        S-->>E: ack {rev}
        E->>E: rec.rev = rev, clear pidx
        E->>E: pushDiff, see "Push"
    end
```

- `createLocal` is in `plugin/src/engine.ts:824`. `sendIndexPut` is in `plugin/src/engine.ts:568`. `index_put` is in `server/src/db.rs:197`.
- The server sees no path. It sees only `path_key` and the encrypted `meta`.

## Push

```mermaid
sequenceDiagram
    participant E as SyncEngine
    participant S as Server
    participant DB as SQLite
    participant O as Other devices
    E->>E: canPush? (connected, rev > 0, no pending index)
    E->>E: data = b64(0x01 || nonce || XChaCha20-Poly1305(contentKey, update, "update:DOC"))
    E->>S: push {id, doc, data}
    S->>DB: seq = docseq + 1, insert (doc, seq, bytes, now)
    S-->>O: update {doc, seq, data}
    S-->>E: ack {id, doc, seq}
    E->>E: ackedSV += state vector of update (kv sv:DOC)
    E->>E: clear dirty if no new local edit
    E->>E: cursor = seq if seq == cursor + 1
    E->>E: maybeCompact
```

- `sendPush` is in `plugin/src/engine.ts:366`. The `Push` handler is in `server/src/ws.rs:127`. `push_update` is in `server/src/db.rs:102`.
- `maybeCompact` uploads an encrypted snapshot after 200 updates, or after 10 updates when the last snapshot is 10 minutes old.

## Offline

- `canPush` is false, so the update stays in y-indexeddb and in `dirty:` or `pidx:`.
- On the next connect, `resync` sends one `push` of `encodeStateAsUpdate(doc, ackedSV)`. See [login.md](login.md#resync).
- Yjs updates are idempotent, so a duplicate push is safe.

## Binary attachments

```mermaid
sequenceDiagram
    participant E as SyncEngine
    participant S as Server
    E->>E: sealed = seal("blob", file, bytes)
    E->>E: hash = sha256(sealed)
    E->>S: HEAD /blob/HASH
    alt 404
        E->>S: PUT /blob/HASH (sealed)
        S->>S: sha256(body) == hash? else 400
        S-->>E: 204
    end
    E->>S: index_put {..., type: "blob", blob: hash}
```

- `uploadBlob` is in `plugin/src/engine.ts:975`.
- A blob has no Y.Doc and no `push`. If the upload fails, the engine marks it `bup:` and sends it again on the next resync.
