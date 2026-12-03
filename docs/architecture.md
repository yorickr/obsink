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

- The engine keeps the last 500 sync events in memory: `push`, `pull`, `create`, `delete`, `rename`, `conflict`, `snapshot`, `restore`, `error`, `connect`, `disconnect`, `plugin`. The log holds no file content and resets on restart.
- "Show sync activity" and a click on the status bar item open the list. "Sync info for this file" shows the state, the server sequence, the snapshot sequence, the server versions, and the last 20 events of one file.

## Community plugins

- `.obsidian/plugins/<id>/data.json` (plugin settings) syncs as a config doc for every plugin except obsink.
- All other files in a plugin folder sync as blobs when "Install and update plugins from other devices" is on. The toggle is off by default. With the toggle off, the device does not send, write or delete plugin files. Folders `node_modules`, `.git`, `cache` and `index` and files over 50 MB do not sync. The CLI always syncs plugin files.
- Per plugin: with the toggle on, the settings tab shows one toggle for each plugin that is installed on the device or has a `manifest.json` on the server. `excludedPlugins` in obsink's `data.json` holds the IDs that are off. Obsink's `data.json` does not sync, so the choice is per device. The device does not send, write or delete the files of an excluded plugin. A local delete of its files does not reach the server. `data.json` of an excluded plugin still syncs.
- Delete a plugin: the "Delete" button in the settings tab calls `deletePlugin` (`plugin/src/engine.ts`). It disables the plugin, then deletes all its files, `data.json` included, here and on the server. Each device that syncs the plugin disables and removes it. The tab then calls `app.plugins.uninstallPlugin` to remove the folder.
- Turn plugin sync on, or turn one plugin on again: `pluginToggled` (`plugin/src/engine.ts`) runs `scan` and then `applyBundle` for each plugin that now syncs. The settings tab then runs `loadManifests` and redraws the list.
- Send: a plugin file uploads after it has not changed for 3 s, and only when the plugin's `manifest.json` parses and has a `version`.
- Receive: `applyBundle` (`plugin/src/engine.ts`) downloads all changed files of one plugin first. It writes the other files, then `manifest.json` last. A failed download stops the bundle until the next resync.
- Rollback check: a bundle with a lower `version` than the installed one is applied only when the `rev` of its `manifest.json` entry is higher than the last applied `rev` (`prev:<id>`).
- `PluginReloader` (`plugin/src/plugins.ts`) applies the changes to the running Obsidian with the internal `app.plugins` calls:
  - New bundle: `loadManifests`, then a reload (`disablePlugin`, `enablePlugin`) of a running plugin, or `syncEnabled`.
  - Enabled set (`syncEnabled`): with plugin code sync on, each installed plugin with its toggle on runs and each plugin with its toggle off stops; `community-plugins.json` has no effect. With plugin code sync off, the set is the list in `community-plugins.json`, and excluded plugins are skipped. It sets `app.plugins.enabledPlugins` to the set, then enables and disables plugins to match it. Mobile skips plugins with `isDesktopOnly`. It runs after catch-up, after a toggle change, after a new bundle, and after a write of `community-plugins.json`.
  - Remote delete of plugin files: `disablePlugin` first.
  - `data.json`: a reload of the plugin 1 s after the write. It waits while the settings tab of that plugin is open. After 3 reloads in 5 minutes the plugin gets no more reloads and the user gets a "restart" notice.
  - `core-plugins.json`, `app.json`, `appearance.json`, `hotkeys.json`: command `app:reload` when Obsidian is in the background or the user did no input for 60 s. Otherwise a notice with a "Reload now" button.
  - Changes before the first catch-up after start: one `app:reload` after the catch-up.
  - A missing internal call gives a "restart Obsidian" notice.
- "Plugin settings kept on this device" lists `plugin-id: key.path` lines. These keys of `data.json` stay out of the Y.Doc (`dropKeys`, `keepKeys` in `plugin/src/engine.ts`).

## CLI mass-delete guard

- A batch of remote deletes or local deletes stops when it is more than 5 files and more than 25% of all known live files. The 25% rule is for small vaults, where a batch can be under the 20-file limit and still delete a large part of the vault. The floor of 5 stops one delete in a tiny vault from counting as a mass delete.
- When the guard fires, interactive mode asks "Continue?". Otherwise the CLI exits with code 1. `--allow-mass-delete` skips the stop and logs a warning.
