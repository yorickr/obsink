# Sending one document

This file shows how a `.md` note goes from the device to the server. Canvas, data and config files use the same flow with a different Yjs model.

## Local event to engine

```mermaid
flowchart TD
    A[vault create / modify event] --> B{tagged self-write with same hash?}
    B -- yes --> Z[ignore]
    B -- no --> C[debounceLocal 150 ms]
    C --> D[localChanged]
    D --> E{classify path: on the allowlist?}
    E -- not synced --> Z
    E -- synced --> F{FileRec exists?}
    F -- no --> G[createLocal]
    F -- yes --> H[reconcile]
    O[open note in editor] --> P[CM6 binding writes to Y.Doc]
    P --> Q[onDocUpdate]
```

- `notifyModified` is in `plugin/src/engine.ts`. `localChanged` is in `plugin/src/engine.ts`.
- `reconcile` (`plugin/src/engine.ts`) compares the disk hash with `lastHash`. It applies the disk text to the Y.Doc with `applyFile`, then calls `pushDiff`.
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
    S->>DB: type change allowed? path_key used by other live file?
    alt path_key used
        S-->>E: reject {reason: "path_conflict", file}
        E->>E: same content: adopt the other file. Different content: rename to "name (conflict DEVICE).md" and store a pending conflict
    else ok
        S->>DB: upsert files, rev = MAX(rev) + 1
        S-->>O: index_entry {entry}
        S-->>E: ack {rev}
        E->>E: rec.rev = rev, clear pidx
        E->>E: pushDiff, see "Push"
    end
```

- `createLocal` is in `plugin/src/engine.ts`. `sendIndexPut` is in `plugin/src/engine.ts`. `index_put` is in `server/src/db.rs`.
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

- `sendPush` is in `plugin/src/engine.ts`. The `Push` handler is in `server/src/ws.rs`. `push_update` is in `server/src/db.rs`.
- `maybeCompact` uploads an encrypted snapshot after 200 updates (the default of `compactAfter` in the plugin and `OBSINK_COMPACT_AFTER` in the CLI), or after 10 updates when the last snapshot is 10 minutes old.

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

- `uploadBlob` is in `plugin/src/blobs.ts`.
- A blob has no Y.Doc and no `push`. If the upload fails, the engine marks it `bup:` and sends it again on the next resync.

Receive:

```mermaid
sequenceDiagram
    participant S as Server
    participant E as SyncEngine
    participant D as Disk
    S-->>E: index_entry {..., type: "blob", blob: hash}
    E->>E: applyEntry -> onRemoteBlob
    E->>S: GET /blob/HASH
    S-->>E: sealed
    E->>E: sha256(sealed) == hash? open("blob", file, sealed)
    E->>D: writeBlobLocal
```

- `applyEntry` is in `plugin/src/engine.ts`. `onRemoteBlob` is in `plugin/src/blobs.ts`. `tryDownloadAttachment` is in `plugin/src/blobs.ts`. `writeBlobLocal` is in `plugin/src/blobs.ts`.
- A device downloads each blob in the index of a path that it syncs. It skips the blobs of other paths. It downloads plugin files only for the plugins that run on it. No link to the file is necessary.
- A file in `<config folder>/plugins/<id>/` does not go through `writeBlobLocal` alone. `onRemoteBlob` schedules `applyBundle`, which writes all changed files of the plugin with `manifest.json` last.
- A file that is not on disk and has no `bs:` state is downloaded. A file that is not on disk but has `bs:` state was deleted on this device. The engine marks the index entry deleted and does not download it.
- `resync` calls `downloadMissingBlobs` (`plugin/src/blobs.ts`) after the pull of all docs. It downloads each blob whose `bs:` state does not match the index, one at a time. A failed download of a normal file also schedules a retry in `onRemoteBlob` (`scheduleDownloadRetry`) after 5 s, 30 s, 2 min, then every 5 min. The first failure adds an `error` activity event. The retry stops when the file is deleted, the blob hash changes or the engine stops. The CLI does the same for `BlobDone::DownloadFailed` in `cli/src/engine/blobs.rs` and logs a `warn` on the first failure.
