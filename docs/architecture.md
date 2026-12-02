# Architecture

```
 device A                         relay server                        device B
 --------                         ------------                        --------
 Obsidian vault                   axum + tokio                        Obsidian vault
   |  vault API                     |                                   |  vault API
 engine  --encrypt-->  WebSocket  per-doc update log (SQLite)  <-- WebSocket --  engine
 Y.Doc per file        /ws        snapshots                    /ws          Y.Doc per file
 y-indexeddb           HTTP       file index (ids, types)      HTTP         y-indexeddb
 CM6 binding           /blob      blobs/<sha256>               /blob        CM6 binding
```

- The server stores opaque bytes: per-doc update log `(doc_id, seq, update)`, snapshots, a file index, devices, and blobs on the filesystem. SQLite runs in WAL mode.
- The server cannot merge encrypted updates. A client compacts: it uploads an encrypted snapshot for `upto = seq`. The server then deletes the updates up to `seq`.
- State vectors stay on the client. Each doc has a server `seq` cursor and an `ackedSV`. On reconnect the client pulls from its cursor and pushes `encodeStateAsUpdate(doc, ackedSV)`. Yjs updates are idempotent, so repeats are safe.
- Client state: the plugin keeps it in IndexedDB. The CLI keeps it in a SQLite database for each folder (WAL mode). Its tables are `files` (ID, path, type, content hash, mtime, size, deleted), `docs` (Yjs state, `seq` cursor, `ackedSV`), `meta` (index `rev`, schema version, device values), `pending` (operations that the server has not acknowledged), and `dirs` (folders that the CLI made).
- Sessions: about 60 s before a session ends, the client logs in again over HTTP and sends `reauth` with the new session on the open WebSocket. The connection stays open.
- Clients are told about live updates through a broadcast of every accepted update to all other connections.
- Garbage collection removes blobs that no live index entry references, after `OBSINK_BLOB_RETENTION_DAYS` days.
- Full message list: `protocol/PROTOCOL.md`. Test vectors: `protocol/vectors/`.

## File types and merge rules

| File | Data model | Merge rule |
|---|---|---|
| `.md` | `body` Y.Text plus `fm` Y.Map | characters in the body, keys in the frontmatter |
| `.canvas` | Y.Map of nodes and edges, one Y.Map per node | per node, per field |
| `.base`, `.yaml`, `.yml`, `.json` | nested Y.Map | per key. A root array of strings is a set |
| other files | immutable encrypted blob, SHA-256 of the ciphertext | last writer wins on the path |

## Paths on the server

The server sees no paths. The index entry has an encrypted `meta` field with the path and a `path_key`. The `path_key` is a keyed BLAKE2b hash of the case-folded, NFC-normalised path. The server keeps `path_key` unique among live files. This gives the same case-insensitive path rule on Windows, macOS, and Linux without the server learning any name.

## Conflicts on paths

- Two devices create the same path while apart: for notes and canvases both files are kept. One gets the name `name (conflict <device>).md`. For other types the files merge by key, or the newer blob wins.
- A rename onto a taken path gets the same conflict name.

## Version history

- The server keeps the newest 20 snapshots per doc (`OBSINK_SNAPSHOT_RETENTION`).
- A client makes a snapshot after 200 updates, or after 10 updates when the last snapshot is 10 minutes old.
- Command "Restore file to an earlier version" lists the snapshots. The chosen version is applied as new edits, so other devices receive it as a normal change.
- The restore dialog shows a line diff of the chosen version against the current text of the open document before it restores. The diff module is `plugin/src/linediff.ts`.

## Plugin activity log

- The engine keeps the last 500 sync events in memory: `push`, `pull`, `create`, `delete`, `rename`, `conflict`, `snapshot`, `restore`, `error`, `connect`, `disconnect`. The log holds no file content and resets on restart.
- "Show sync activity" and a click on the status bar item open the list. "Sync info for this file" shows the state, the server sequence, the snapshot sequence, the server versions, and the last 20 events of one file.

## CLI mass-delete guard

- A batch of remote deletes or local deletes stops when it is more than 5 files and more than 25% of all known live files. The 25% rule is for small vaults, where a batch can be under the 20-file limit and still delete a large part of the vault. The floor of 5 stops one delete in a tiny vault from counting as a mass delete.
- When the guard fires, interactive mode asks "Continue?". Otherwise the CLI exits with code 1. `--allow-mass-delete` skips the stop and logs a warning.
