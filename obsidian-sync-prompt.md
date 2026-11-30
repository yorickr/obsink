# Task

Build a new product in one repository: a live sync engine for Obsidian vaults. It has two parts: an Obsidian plugin (client) and a relay server (backend). Build both. Do not build a generic plain-text folder sync. The product must know Obsidian file types and sync each type by its own rules.

# Repository layout

- `plugin/` - Obsidian plugin (TypeScript).
- `server/` - relay server (Rust).
- `protocol/` - shared message definitions and test vectors used by both parts.
- `docker/` - Dockerfile and compose example for the server.
- `README.md` - setup, architecture, and how to self-host.

# Goals

- Live sync across many devices. A change on one device shows on the others within about one second while they are online.
- No conflicts for text. Concurrent edits merge at character level.
- The server cannot read vault content (end-to-end encryption).
- The server is one static binary that a user can self-host behind Caddy.
- The plugin does not disturb the editor. No cursor jumps and no note reloads from remote edits.

# Tech stack (fixed)

Plugin:
- TypeScript, Obsidian API, CodeMirror 6.
- Yjs as the CRDT.
- `y-codemirror.next` for the editor binding and Yjs awareness for remote cursors.
- `y-indexeddb` for local persistence (works on desktop and mobile).
- libsodium (`libsodium-wrappers`) for encryption.
- esbuild for the build.

Server:
- Rust with `axum`, `tokio`, and `yrs` (wire-compatible with Yjs).
- WebSocket for live updates. HTTP for blobs, auth, and the file index.
- SQLite (WAL mode) through `rusqlite` or `sqlx`.
- Content-addressed blob store on the filesystem (`blobs/<sha256>`).
- No CouchDB, Postgres, or Redis.

# Data model by Obsidian file type

- Notes (`.md`): body is a Y.Text. Frontmatter is parsed into a Y.Map, so changes to different properties both survive. On write to disk, serialise the frontmatter back to normal YAML.
- Canvas (`.canvas`): Y.Map keyed by node ID and edge ID.
- Bases and other YAML or JSON files: key-level Y.Map.
- Attachments: immutable blobs by SHA-256. Last-writer-wins on the path. Download on demand.
- Every file has a stable file ID assigned by the system. A rename changes the path on that ID. A rename and a concurrent edit must merge cleanly.
- Link rewrites that Obsidian makes after a rename are normal edits to other documents. They sync like any edit.

# `.obsidian` configuration

Three classes:
- Shared, merged per key: appearance, hotkeys, core plugin settings, community plugin list, plugin `data.json`.
- Per device, never synced: `workspace.json`, `workspace-mobile.json`, caches.
- Plugin code sync: optional setting, off by default, with pinned versions.

# Editor integration

- For the open note, bind the Y.Text to CodeMirror 6. Remote edits arrive as editor transactions. Show remote cursors.
- For closed notes, write to disk through the Obsidian vault API (`vault.process`, `vault.modify`), not raw filesystem calls.
- Tag the plugin's own writes and ignore the modify events they raise.
- Normalise paths on the server, because Windows and macOS ignore case and Linux does not.

# Server design

- Per document: append-only table of Yjs updates `(doc_id, seq, update)` plus periodic snapshots.
- File index table: file ID, current path, type, deleted flag.
- Device table: device ID, token hash, created time.
- Clients connect over WebSocket. On connect and on reconnect, they exchange state vectors and send only missing updates.
- The server broadcasts each accepted update to all other connected clients of the same vault.
- Blob endpoints: `PUT /blob/<hash>`, `GET /blob/<hash>`. The server checks that the hash matches the body.
- Auth: one token per device. Pairing flow: the server prints a one-time pairing code, and the plugin exchanges it for a device token.
- Garbage collection: delete blobs that the file index does not reference after a retention period.

# Encryption

- Key derived from a user passphrase with Argon2 on the client. The key never goes to the server.
- Encrypt every update, snapshot, and blob with XChaCha20-Poly1305.
- Path and file names are in the encrypted index. The server sees only file IDs.
- The server cannot merge encrypted updates. Compaction runs on a client: one client uploads an encrypted snapshot and the server then deletes the older updates it covers.

# Client behaviour

- On startup, read the local IndexedDB state, connect, and sync by state vector. Load note content lazily: open notes first, then a background pass.
- Sync when Obsidian is in the foreground. On mobile, catch up from the log on resume.
- Show sync state in the status bar: connected, syncing, offline, error.
- Provide a command to restore a file to an earlier version from CRDT history.

# Known hard problems to handle

- Plugin writes raise Obsidian modify events: tag and ignore them.
- CRDT history grows: implement snapshots and compaction.
- External edits to a closed file (another app): diff the new text against the CRDT state and apply the result as ops.
- Mobile cannot sync in the background: accept this and document it.

# Deliverables

1. Working plugin that installs in Obsidian (manifest, `main.js`, settings tab).
2. Working server binary and a Docker image.
3. Shared protocol definitions with test vectors.
4. Tests: unit tests for merge rules per file type, an integration test with two simulated clients and the real server, and a test for reconnect after offline edits.
5. README with architecture, threat model, and self-hosting steps.

# Working rules

- Build in this order: protocol, server (updates, WebSocket, SQLite), plugin with notes only, then blobs, canvas, frontmatter map, `.obsidian` config, encryption, compaction.
- Do not add features that this prompt does not list.
- Do not add comments to config files.
- Run the test suite at the end of each major stage, not after every edit.
