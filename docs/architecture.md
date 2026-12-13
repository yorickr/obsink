# Architecture

## Overview

```mermaid
flowchart LR
  subgraph A["device A"]
    VA["Obsidian vault"] <-->|vault API| EA["engine<br/>Y.Doc per file<br/>y-indexeddb<br/>CM6 binding"]
  end
  subgraph S["relay server (axum + tokio)"]
    LOG[("per-doc update log<br/>SQLite")]
    SNAP["snapshots"]
    IDX["file index<br/>(ids, types)"]
    BLOB["blobs/&lt;sha256&gt;"]
  end
  subgraph B["device B"]
    VB["Obsidian vault"] <-->|vault API| EB["engine<br/>Y.Doc per file<br/>y-indexeddb<br/>CM6 binding"]
  end
  EA <-->|"encrypted, WebSocket /ws"| S
  EA <-->|"HTTP /blob"| S
  EB <-->|"encrypted, WebSocket /ws"| S
  EB <-->|"HTTP /blob"| S
```

- The server stores opaque bytes: per-doc update log `(doc_id, seq, update)`, snapshots, a file index, devices, and blobs on the filesystem. SQLite runs in WAL mode with `synchronous=FULL`, so a committed write survives a crash. The server writes each blob to a temp file, syncs it, renames it, and syncs the blob folder before it answers `PUT`. `HEAD` answers `200` only when the file length equals the recorded size. `PUT` writes the file again when the length differs.
- The server cannot merge encrypted updates. A client compacts the log (see Sync protocol).

## Server

### Paths on the server

The server sees no paths. The index entry has an encrypted `meta` field with the path and a `path_key`. The `path_key` is a keyed BLAKE2b hash of the case-folded, NFC-normalised path. The server keeps `path_key` unique among live files. This gives the same case-insensitive path rule on Windows, macOS, and Linux without the server learning any name.

### Blob garbage collection

- Garbage collection removes blobs that no live index entry references, after `OBSINK_BLOB_RETENTION_DAYS` days. It never removes a blob younger than 1 hour (`BLOB_GRACE_SECS`), also with retention 0.
- Garbage collection and `PUT /blob` take the same lock (`blob_lock`). Garbage collection removes the file first, then the `blobs` row.
- `index_put` with a new `blob` for a file adds a row to `blob_history` (`file`, `rev`, `blob`, `meta`, `created`). `Db::blob_versions` lists the older and the current blobs of a file, newest first, for blobs that still have a `blobs` row. The message `blob_versions` (`{t, id, file}`) returns this list with `rev`, `blob`, `meta`, `created` and `size`. It also works for a deleted file. `Db::forget_blobs` deletes the history rows of the removed blobs, so history has the age limit of `OBSINK_BLOB_RETENTION_DAYS`.
- `index_put` with a `blob` that has no `blobs` row gets `error` (`blob not uploaded`). A referencing `index_put` clears `unref_since`.

### Index epoch

- The `vault` table key `epoch` holds 16 random hex characters. `Db::open` creates it when it is missing. The server sends it in `ready`.
- `obsink-server restore <backup-dir>` copies `sync.db` and the files of `blobs` from the backup into `OBSINK_DATA` and sets a new epoch (`Db::new_epoch`). It refuses when a server runs on the data directory (lock file `server.lock`) or when the database cannot be opened. A database file that you copy back by hand does not change the epoch, so always use `restore`.
- `obsink-server backup <dest>` writes `sync.db` (`Db::backup_to`: `VACUUM INTO` `sync.db.tmp`, flush, rename) and copies the files of `blobs` that are not yet in `<dest>/blobs`. It is safe while the server runs. `restore` reads this directory.
- The saved index rev moves only past changes that the device applied (`bumpIndexRev`, `bump_index_rev`): not past a failed entry, not past a live entry before the index pull of the connection is applied, and through an own confirmed change only when it reached the rev before it.
- A client stores the last epoch (plugin kv key `meta:epoch`, CLI meta key `epoch`). A different epoch resets the index rev (`resetIndexRev` in `plugin/src/engine.ts`, `reset_index_rev` in `cli/src/engine.rs`), so the client pulls the whole index again. The reset marks each local tombstone as an unsent index entry, so a live server entry does not bring the file back. After the pull, each live file with rev 0 (the index does not have it) is queued like a new file. A doc is sent in full (acked reset, dirty set), and a blob is uploaded (`queue_unknown_files` in `cli/src/engine.rs`, `queueUnknownFiles` in `plugin/src/engine.ts`). The queue is built from stored state (rev 0, unsent index entries, dirty docs), so a client that stops after the reset finishes the queue on the next connect.

## Client state

- The plugin keeps its state in IndexedDB.
- The CLI keeps its state in a SQLite database for each folder (WAL mode). Its tables are `files` (ID, path, type, content hash, mtime, size, deleted), `docs` (Yjs state, `seq` cursor, `ackedSV`), `meta` (index `rev`, schema version, device values), `pending` (operations that the server has not acknowledged), `dirs` (folders that the CLI made), `conflicts` (pending conflicts), and `old_copies` (possible old copies that wait for a decision).

## Sync protocol

Full message list: `protocol/PROTOCOL.md`. Test vectors: `protocol/vectors/`.

### Reconnect, live updates, and compaction

- State vectors stay on the client. Each doc has a server `seq` cursor and an `ackedSV`. On reconnect the client pulls from its cursor and pushes `encodeStateAsUpdate(doc, ackedSV)`. Yjs updates are idempotent, so repeats are safe. The server's confirmation marks only the content of the confirmed message as sent. In the plugin, the update of one keystroke confirms the doc only when the edits before it are confirmed (`sentVer` in `DocState`, `confirm` in `plugin/src/engine.ts`).
- Clients are told about live updates through a broadcast of every accepted update to all other connections.
- Compaction: a client uploads an encrypted snapshot for `upto = seq`. The server then deletes the updates up to `seq`.
- The plugin writes the `seq` cursor of a doc to its store only after the y-indexeddb write of the doc state is complete (`setCursor`, `awaitStored` in `plugin/src/state.ts`). The in-memory cursor moves at once; the stored value always covers state that is already on disk.
- A doc is broken when an update fails to decrypt or apply (`applyRemoteBytes` in `plugin/src/engine.ts`, `apply_remote_bytes` in `cli/src/engine.rs`). The engine shows the error (an `error` event in the plugin). A broken doc keeps its cursor, so the next pull gets the failed update again. It is never compacted into a snapshot. A snapshot that applies without error clears the state. The mark is in memory only, so a restart retries the update.
- The CLI writes a downloaded file with `write_synced` (`cli/src/fs.rs`): `write_all`, then `sync_all`.

### Diagram: reconnect, broadcast, and compaction

```mermaid
sequenceDiagram
  participant A as client A
  participant S as server
  participant B as client B
  Note over A,S: reconnect
  A->>S: pull from cursor (seq)
  S-->>A: updates after seq
  A->>S: push encodeStateAsUpdate(doc, ackedSV)
  S-->>B: broadcast of the accepted update
  Note over A,S: compaction
  A->>S: encrypted snapshot, upto = seq
  S->>S: delete updates up to seq
```

- A send that fails (push, index entry, blob upload) is tried again only at the next connection, in both clients. `obsink sync --once` then ends with exit code 1.

### Sessions

- About 60 s before a session ends, the client logs in again over HTTP and sends `reauth` with the new session on the open WebSocket. The connection stays open.

### Diagram: session renewal

```mermaid
sequenceDiagram
  participant C as client
  participant S as server
  Note over C,S: WebSocket open
  C->>S: HTTP login (about 60 s before the session ends)
  S-->>C: new session
  C->>S: reauth (new session, on the open WebSocket)
```

## File types and merge rules

The config folder:

- Plugin: always `vault.configDir` of Obsidian.
- CLI: the top-level folder that holds `obsink-settings.json`, on disk or in the server index (`detect_config_dir` in `cli/src/settings.rs`). With more than one, `.obsidian` wins, then the first name. With none, it is `.obsidian`.
- Hidden folders: the CLI does not walk or watch a folder whose name starts with `.`, except the config folder and the names that an allowlist pattern gives (`hidden_skipped` in `cli/src/classify.rs`).

Classification (`classify` in `cli/src/classify.rs` and `plugin/src/classify.ts`):

1. An invalid path does not sync.
2. `obsink-settings.json` in the config folder is a config file. It always syncs.
3. A path that the `allowlist` of the settings does not match does not sync. A wildcard does not match a name that starts with `.`, so hidden files and folders sync only when a pattern names them. There are no other rules for hidden or temporary files.
4. The config folder rules, the plugin rules, then the extension.

For a path that does not sync, a device changes nothing on the disk for a remote change or delete, and sends nothing for a local change or delete.

The index `rev` also moves past the entries of such paths. The CLI therefore stores the allowlist of its last full index pull (meta key `allowlist`). When the allowlist differs, it pulls the whole index again (`pull_allowed` in `cli/src/engine.rs`). It then writes the pulled docs to disk. After a failure, it tries again after a delay or on the next connection. A file that was also edited while excluded replaces the remote text.

| File | Data model | Merge rule |
|---|---|---|
| `.md` | `body` Y.Text plus `fm` Y.Map | characters in the body, keys in the frontmatter |
| `.canvas` | Y.Map of nodes and edges, one Y.Map per node | per node, per field |
| `.base`, `.yaml`, `.yml`, `.json` | nested Y.Map | per key. A root array of strings is a set. Other arrays are one value per key. A key is written only when its value differs from the stored value (deep equality, key order ignored), so two devices that write the same value cause no change. For different values on the same key, the last write wins |
| other files | immutable encrypted blob, SHA-256 of the ciphertext | the server keeps the old blobs (`blob_history`). A change on both sides keeps both versions, the other one as a conflict copy |

A note, canvas or data file above the large file limit (`largeFileLimitMiB` in `obsink-settings.json`) is a blob and follows the blob rule. The limit does not apply to config files.

A file keeps its type until its next local edit. At that edit the client classifies it with the current rules and converts it when the type differs (`SyncEngine.convertType` in `plugin/src/engine.ts`, `Engine::convert_type` in `cli/src/engine.rs`). A change of the settings or a rename converts nothing. The file keeps its ID and history. A conversion from `blob` needs a connection; offline it happens at a later scan. The allowed changes are in `protocol/PROTOCOL.md`.

A synced JSON, YAML, canvas or config file that does not parse is not synced until it is valid. The engine shows one warning when the file turns invalid (an `error` activity event in the plugin, one `warn` log line in the CLI). The warning shows again only after the file parsed once more.

Device-local config, not synced:

- `community-plugins.json` in the config folder.

## Conflicts on paths

- Two devices create the same path while apart. The files have different file IDs, so the CRDT does not merge them. The server rejects the second `index_put` with `path_conflict`, or the device sees the other entry first. The device that finds the clash (`lose_collision` in `cli/src/engine/conflicts.rs`, `loseCollision` in `plugin/src/conflicts.ts`) decides:
  - Note or canvas with identical content (`content_equal` / `contentEqual` of the local file and the other doc): the device adopts the other file. No conflict copy.
  - Note or canvas, and the other doc has no content yet (the other device has not pushed): the answer is not decided. The device keeps its file and holds the reconcile of the other file. It decides again when the other doc has content (the CLI decides again every 5 s, the plugin decides again when the other doc receives an update). After 30 s without content, the files are treated as different.
  - Note or canvas with different content: both files are kept. The local file is renamed to `name (conflict <device>).md` and the clash is stored as a pending conflict.
  - `.json`, `.yaml`, `.base` and config files: the device adopts the other file. The keys of the local file are merged into it, so keys from both stay. For the same key the local value wins. For `obsink-plugins.json` in the config folder, the IDs of both lists stay.
  - Blobs: the local file is adopted when it was never uploaded, otherwise both are kept without a pending conflict.
  - Same file ID: the CRDT merges. There is no conflict.
  - Adopting a file that was already uploaded (`rev > 0`) also sends a delete for its file ID, so other devices do not keep a stale copy.
- A blob edited on this device and changed on another device while apart: the plugin (and the CLI, `move_to_conflict_copy` in `engine.rs`) renames the local file to `name (conflict <device>).ext`, downloads the remote blob to the original path, and stores a pending conflict with `kind: "blob"` (`onRemoteBlob` and `keepBlobCopy` in `plugin/src/blobs.ts`). The dialog shows device, time and size, not a diff. Keep mine uploads the conflict copy as the new blob of the original file and deletes the copy, keep theirs deletes the copy, keep both keeps both files.
- An attachment renamed on this device and changed on another device combines: the new name and the new content, without a conflict copy (`take_remote_blob` in `cli/src/engine.rs`, `takeRemoteBlob` in `plugin/src/engine.ts`).
- A local edit of an attachment while a newer remote version waits (the download failed or still runs) follows the same rule: the device does not upload over the remote version (`reconcile_blob` in `cli/src/engine/blobs.rs`, `reconcileBlob` in `plugin/src/blobs.ts`).
- A pending conflict stores the file ID of the conflict copy, the file ID at the original path and the original path. Only the device that found the clash holds it (CLI: table `conflicts` in `state.db`, plugin: kv keys `conflict:<file>`). It ends when either file is deleted, locally or by another device, or when the user resolves it. Sync of other files continues while a conflict is pending.
- Resolve, with "mine" = the conflict copy and "theirs" = the file at the original path:
  - Keep mine: the file at the original path is deleted, the conflict copy is renamed back to the original path.
  - Keep theirs: the conflict copy is deleted.
  - Keep both: the files stay and the entry ends.
- The plugin shows a notice with a "Resolve" button when a conflict is found. The command "Resolve sync conflicts" opens the same dialog, with a line diff of theirs against mine. The CLI has `obsink conflicts list [folder]`, `obsink conflicts diff <path>`, and `obsink conflicts keep-mine|keep-theirs|keep-both <path>`. `<path>` is the conflict copy or the original path.
- A rename onto a taken path gets the same conflict name.
- A remote rename onto a path where this device has another file follows the rules above before it renames (`rename_onto` in `cli/src/engine.rs`, `renameOnto` in `plugin/src/engine.ts`). A synced file at that path is not a clash: it moves to a conflict name on this device only, until its own index entry arrives. A rename that fails keeps the old path in the record, shows as failed, and is tried again at the next connect.
- A device that has a file at a synced path but never synced it (for example a device that joins) keeps the server content. When the content differs, the local file becomes a conflict copy. For `obsink-plugins.json`, the IDs of both lists stay (`reconcile` in `cli/src/engine.rs`, `mergeDisk` in `plugin/src/engine.ts`).
- A file renamed while the plugin was off keeps its file ID. `scan` (`plugin/src/engine.ts`) collects the new files and the live records whose path is gone from disk. `matchRenames` matches a record with a known hash to one new file of the same type by content hash (`fastHash` of the text for notes and canvases, SHA-256 for blobs), and gives the record the new path with the same file ID. Only the unmatched files go to `createLocal`, and only the unmatched records can count as local deletes. The CLI does the same in `scan_once` with `by_hash`.
- A local file with no live record at its path is checked before it is uploaded as a new file, in every sync (`oldCopy` in the plugin, `old_copy` in `cli/src/engine.rs`). An empty file is never an old copy. A record matches when it has the same type and the same content. A record that moved wins over a deleted record with equal content.

| Local file vs. matching record | Result |
|---|---|
| Content differs | Not an old copy. The file is uploaded as a new file. |
| Content equal, record moved on the server (live record at another path, and that path is not on disk) | Removed locally, not uploaded, whatever the mtime. The live file downloads at its new path. |
| Content equal, record deleted, mtime newer than the last time this device saw the record | Not an old copy. The file is uploaded as a new file. |
| Content equal, record deleted, mtime older or unknown | The user decides: "Remove local copy" or "Keep and sync as new file". Until then the file stays on disk and is not uploaded. |

  - A deleted record matches by `path_key`. The last-seen time is `seen` of the record, with the enrollment time (`enrolledAt`) as fallback, in the plugin. In the CLI it is `Rec.mtime_ms` when above 0, else `enrolled_ms`. When the time is unknown, the result is "the user decides". A record whose blob was removed by `gc_blobs` cannot be compared, so the file is uploaded as a new file.
  - Plugin: the question waits in `pendingOldCopies`. A notice with a "Decide" button, and the command "Decide on possible old copies", open `OldCopyModal`. `resolveOldCopy` takes "remove" or "keep". After "keep" the path is in `keptAfterDelete`, so the next sync uploads it as a new file without asking.
  - CLI: with a terminal, `confirm` asks. Yes removes the file, no uploads it as a new file. Without a terminal the file stays and is not uploaded, its path goes into the table `old_copies` of `state.db`, and one `warn` is logged per path. `obsink status` lists the stored paths that still exist on disk.
  - For blobs only live records with the same file name are checked for a move.
  - Notes and canvases are compared with `content_equal` / `contentEqual` on the rendered doc, blobs with the SHA-256 of the plaintext. The CLI deletes the file, the plugin moves it to the trash.

## Local edit protection

- Before a remote delete removes a local file, the device compares the disk with the last synced state (`docEditedLocally` in the plugin, `edited_locally` in the CLI). A note or canvas is edited when its editor or file state is dirty, or when the disk hash differs from `last_hash`. A blob is edited when its upload is pending or its SHA-256 differs from the synced one.
- An edited file stays on disk. It syncs again as a new file with a new file ID. An unedited file is removed.
- A remote blob change on a locally edited blob does not overwrite the local file. The blob conflict copy described in "Conflicts on paths" keeps the local edit. If the disk bytes equal the remote blob, there is no conflict.
- A write of a note to disk (`VaultFS.write(path, content, base?)`) returns `false` when the text on disk changed since the read. `ObsidianFS.write` uses `vault.process` for this. The engine then merges by line (`merge3` in `plugin/src/linediff.ts`, `Engine.writeMerged`) the text it read, the text now on disk and the doc text. It applies the user's edit to the doc and writes the merge. When two edits overlap, the engine keeps the text on disk and reconciles again until the disk and the doc agree.
- The plugin (kv key `base:<file>`) and the CLI (`meta` key `base:<file>`) keep the text of each note that the file and the doc last agreed on. A disk edit that arrives before a remote change is written merges by line against this text (`mergeKeepingOurs` in `plugin/src/linediff.ts`, `merge3` in `cli/src/linediff.rs`), so the missing remote text is not read as a delete. Where the two edits overlap, the disk text stays.
- A remote delete, rename or move also removes the folders that are empty after it, up to the vault root. The plugin keeps the config folder. A CLI removes any empty folder, not only the folders in `dirs`. The plugin (`pruneEmptyDirs` in `plugin/src/obsidian-fs.ts`) keeps a folder that holds a hidden entry (a name that starts with `.`), where Node `fs` is available (desktop). Where it is not, it removes the folder.

## Version history

- The server keeps the newest 20 snapshots per doc (`OBSINK_SNAPSHOT_RETENTION`).
- A client makes a snapshot after 200 updates (the default of `compactAfter` in the plugin and `OBSINK_COMPACT_AFTER` in the CLI), or after 10 updates when the last snapshot is 10 minutes old.
- Command "Restore file to an earlier version" lists the snapshots. The chosen version is applied as new edits, so other devices receive it as a normal change.
- The restore dialog shows a line diff of the chosen version against the current text of the open document before it restores. The diff module is `plugin/src/linediff.ts`.
- Command "Restore file to an earlier version" on an attachment lists the older blobs of the file with time and device name (message `blob_versions`). The chosen blob is written to disk and uploaded as the new current blob. `SyncEngine.restoreBlobVersion` does this.
- Command "Restore a deleted file" lists the deleted files of the index (`SyncEngine.listDeleted`). `DeletedModal` shows them with a search box, newest deletion first, in the groups "Today" and "Earlier". It takes the time and device from the newest local `delete` entry of each file in `SyncEngine.auditLog`; without that entry, a file shows only its folder. `restoreDeleted` pulls the doc of a note from cursor 0, or downloads the newest blob of an attachment, clears `deleted`, and sends the index entry. If a live file holds the path, the file comes back under a "(conflict <device>)" path.
- The CLI does the same. `obsink history <path>` on an attachment lists the older blobs (rev, time, size, device). `obsink restore <path> --version <rev>` restores a blob version and sends the index entry with that blob. `obsink restore <path> --deleted` restores a deleted file by its old path (`Engine::restore_deleted` in `cli/src/engine.rs`) with the same rules as the plugin. If several deleted files had the path, it lists their IDs and stops.

- A converted file has snapshots and older blobs under one ID. Both commands and `obsink history` list both. A restore of a version of the other type writes it to disk as a local edit.

## Plugin activity log

- The engine keeps the last 500 sync events of this device in memory: syncing, file changes, conflicts, snapshots, restores, errors, connection changes and plugin installs. The log holds no file content and resets on restart. The shared audit log (next section) keeps the events that matter across devices.
- "Show sync activity" and a click on the status bar item open the list. While files have failed, the click opens "Resolve sync conflicts". The window has a second tab, "Shared audit log". The command "Show shared audit log" opens that tab. "Sync info for this file" shows the state, the server sequence, the snapshot sequence, the server versions, and the last 20 events of one file.
- A note or attachment that fails to write or upload does not stop the resync (`SyncEngine.fileFailed`). The failure is stored under `fail:` in IndexedDB, and failed notes are tried again at the next connect. "Resolve sync conflicts" lists the failures (`SyncEngine.pendingFailures`), and the status bar shows their count.

## Audit log

One log for all devices, kept on the server. It shows what happened and which device did it.

- The server sets the device (from the session) and the time (its own clock) on each row. Devices can only append.
- The server writes rows without a payload for its own events: pushes, snapshots, index updates, path conflicts, connects, disconnects, successful, failed and repeated logins, oversize frames, pairings, blob uploads and revocations.
- Devices send their own events. The payload is encrypted, so the server cannot read it. It holds the path, the document, the sequence, the other file of a conflict, a message and the app version. The events are conflicts, renames, deletes, restores, compactions, errors and resyncs. Only local renames and deletes are logged, because a remote change is already in the push row of the device that made it.
- A reader finds the other device of a conflict from the latest index update row of the file that won.
- A client queues a limited number of events in memory and sends them when the connection is open. A failed send does not block sync. When the queue is full, the oldest event is dropped.
- Routine client push and pull events stay in the activity log of the device.
- Pruning runs after each insert and in the garbage collection loop. It deletes rows older than `OBSINK_AUDIT_RETENTION_DAYS` (default 7) and all but the newest `OBSINK_AUDIT_MAX_ROWS` (default 100000). It needs no key.
- Readers: the plugin tab "Shared audit log", `obsink log [--since <dur>] [--device <name or id>] [--kind <kind>]`, and `obsink-server audit [--since <dur>]` (plaintext columns, payload shown as `<encrypted>`).

## Community plugins

### What syncs

- `<config folder>/plugins/<id>/data.json` (plugin settings) syncs as a config doc for every plugin except obsink.
- All other files in a plugin folder sync as blobs when "Install and update plugins from other devices" is on. The device uploads the files of all installed plugins. It downloads only the files of the plugins that run on it. The toggle is off by default. With the toggle off, the device does not send, write or delete plugin files, does not change which plugins run, and does not write `community-plugins.json`. Folders `node_modules`, `.git`, `cache` and `index` and files over 50 MB do not sync. The CLI always syncs plugin files.
- The device writes only the files of the plugins that run on it. A remote delete of plugin files removes the local files when the toggle is on and the override is not `"off"`. A local delete of the files of a plugin that does not run here does not reach the server. `data.json` of every plugin syncs.

### Shared list and per-device override

- Shared list: `<config folder>/obsink-plugins.json` is a JSON array of the plugin IDs that run on all devices. It syncs as a config file, and a root array of strings merges as a set. The engine reads it from the disk (`sharedPlugins` in `plugin/src/bundles.ts`).
- `<config folder>/community-plugins.json` is per device and does not sync. With the toggle on, Obsink writes it on each device.
- Per-device override: `pluginOverrides` in obsink's `data.json` maps a plugin ID to `"on"` ("Always on here") or `"off"` ("Always off here"). An ID that is not in the record follows the shared list. Obsink's `data.json` does not sync.
- `runsHere` (`plugin/src/classify.ts`): a plugin runs on a device when its override is `"on"`, or when it has no override and its ID is in the shared list. Mobile never runs a plugin with `isDesktopOnly`. `pluginSync(id)` is true when the toggle is on (upload). `pluginRuns(id)` is true when the toggle is on and the plugin runs here (download, write).
- After each write of the shared list, local or remote, the engine calls `pluginToggled` for the changed IDs and the `sharedChanged` hook, which runs `syncEnabled`.
- A local write of `community-plugins.json` that Obsink did not make (for example from Obsidian's Community plugins tab) changes the shared list: a plugin that turned on or off and has no override on this device is added to or removed from the list (`enabledWritten` in `plugin/src/bundles.ts`).
- First start: with the toggle on, when neither the server nor the disk has `<config folder>/obsink-plugins.json`, `ensureSharedPlugins` makes it from the IDs in the local `community-plugins.json`, without obsink.
- Turn plugin sync on, or change the shared list or an override: `pluginToggled` (`plugin/src/bundles.ts`) runs `scan` and then `applyBundle` for each plugin that now syncs. The settings tab then runs `loadManifests` and redraws the list.

### Settings tab

- With the toggle on, the tab shows one row for each plugin that is installed on the device, has a `manifest.json` on the server, or is in the shared list. Each row has a toggle "Enabled on all devices" (the shared list), a dropdown "On this device" (the override), and the "Delete" button. The list redraws through `ObsidianInternals.onPluginsChanged`.
- Delete a plugin: the "Delete" button calls `deletePlugin` (`plugin/src/bundles.ts`). It disables the plugin, then deletes all its files, `data.json` included, here and on the server, and removes the ID from the shared list. The tab asks for confirmation in an Obsidian modal, and removes the override. Each device with the toggle on disables and removes it, also when the plugin does not run there. A device with the override `"off"` keeps its files. The tab then calls `ObsidianInternals.uninstall` to remove the folder.
- Section "Synced settings": `addSyncedSetting` (`plugin/src/main.ts`) adds one field for each key of `VaultSettings` (`plugin/src/settings.ts`). A valid value goes into `obsink-settings.json` (`VaultSettingsStore.save`). An invalid value shows a notice and is not saved.

### Send and receive

- Send: `uploadBundle` (`plugin/src/bundles.ts`) uploads the files of one plugin after they have not changed for 3 s, `manifest.json` last. It uploads only when the local `manifest.json` parses and has a `version`, and the server has no `manifest.json` for the plugin or an older `version` (`cmpVersion`). The same version with other bytes does not upload. `serverManifestVersion` keeps the server version per blob hash in the kv store (`mv:<blob>`).
- Receive: `applyBundle` (`plugin/src/bundles.ts`) downloads all changed files of one plugin first. It writes the other files, then `manifest.json` last. A failed download stops the bundle until the next resync.
- Rollback check: a bundle with a lower `version` than the installed one is applied only when the `rev` of its `manifest.json` entry is higher than the last applied `rev` (`prev:<id>`).

### Diagram: plugin bundle send and receive

```mermaid
flowchart TD
  subgraph Send["Send: uploadBundle"]
    S1["files of one plugin unchanged for 3 s"] --> S2{"local manifest.json parses<br/>and has a version?"}
    S2 -- no --> S5["no upload"]
    S2 -- yes --> S3{"server has no manifest.json<br/>or an older version?"}
    S3 -- no --> S5
    S3 -- yes --> S4["upload the files, manifest.json last"]
  end
  subgraph Receive["Receive: applyBundle"]
    R1["download all changed files of one plugin"] --> R2{"all downloads ok?"}
    R2 -- no --> R5["bundle stops until the next resync"]
    R2 -- yes --> R3["write the other files"]
    R3 --> R4["write manifest.json last"]
  end
```

### Applying changes to the running Obsidian

`PluginReloader` (`plugin/src/plugins.ts`) applies the changes through `ObsidianInternals` (`plugin/src/obsidian-internals.ts`):

- New bundle: `loadManifests`, then a reload (`disablePlugin`, `enablePlugin`) of a running plugin, or `syncEnabled`.
- Enabled set (`syncEnabled`): with plugin code sync on, each installed plugin that runs here is enabled and each other plugin is disabled. Then it writes `community-plugins.json` with the running set and obsink through `writeEnabled` (`plugin/src/bundles.ts`), which tags the write so that it does not change the shared list, and sets `app.plugins.enabledPlugins` to the same set. With plugin code sync off, it does nothing. It runs after catch-up, after a change in the settings tab, after a new bundle, and after a write of the shared list.
- Remote delete of plugin files: `disablePlugin` first.
- `data.json`: a reload of the plugin 1 s after the write. It waits while the settings tab of that plugin is open. After 3 reloads in 5 minutes the plugin gets no more reloads and the user gets a "restart" notice.
- `core-plugins.json`, `app.json`, `appearance.json`, `hotkeys.json`: command `app:reload` when Obsidian is in the background or the user did no input for 60 s. Otherwise a notice with a "Reload now" button.
- Changes before the first catch-up after start: one `app:reload` after the catch-up.
- A missing internal call gives a "restart Obsidian" notice.

## Mass-delete guard

- The CLI and the plugin both use the same rule (`MassDeleteRule` in `protocol/src/mass_delete.rs`, `isMassDelete` in `plugin/src/settings.ts`). A batch of remote deletes or local deletes counts as a mass delete when it is more than `fileCount` files, or when it is more than `percentMinFiles` files and more than `percent` of all known live files. The three keys are in `massDelete` of `obsink-settings.json`. The percent rule is for small vaults, where a batch can be under `fileCount` and still delete a large part of the vault. `percentMinFiles` stops one delete in a tiny vault from counting as a mass delete.
- CLI: when the guard fires, interactive mode asks "Continue?". Otherwise the CLI exits with code 1. `--allow-mass-delete` skips the stop and logs a warning.
- Plugin (`massGuard` in `plugin/src/engine.ts`): each check reads the current values of the rule. The option `confirmMassDelete` asks the user. It asks once for the local deletes that `scan` finds, once for each index pull for remote deletes, and once for each batch of live deletes. Both clients hold a live delete and the index entries after it until half a second passes without one (`LIVE_DELETE_WAIT` in the CLI, `LIVE_DELETE_WAIT_MS` in the plugin). The plugin holds local deletes the same way (`sendLocalDeletes` in `plugin/src/engine.ts`). If the user refuses, the sync stops with the status "stopped: mass delete". Pause sync, then Resume sync, or restart Obsidian to continue.
