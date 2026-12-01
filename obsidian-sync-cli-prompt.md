# Task

Build a command-line client for the existing Obsidian live sync system. The CLI is a Rust program. It syncs one local folder with the relay server. It does the same work as the Obsidian plugin, but it has no Obsidian and no editor. It watches the folder, pushes local changes, and writes remote changes to disk.

Work in the existing repository. Add a new crate `cli/` next to `server/`. Do not change the server protocol. Do not change the plugin. If you find a protocol gap, write it down in your final report and do not fix it.

# First: read these files

The plugin is the reference. The CLI must produce and read exactly the same bytes as the plugin. Read all of these before you write code:

- `README.md` (treat it as project rules)
- `protocol/PROTOCOL.md`
- `protocol/vectors/crypto.json`, `frames.json`, `paths.json`
- `plugin/src/models.ts` and `plugin/src/codec.ts` (Yjs document layout for each file type)
- `plugin/src/engine.ts` (sync loop, cursors, ackedSV, compaction, renames, conflicts, history)
- `plugin/src/crypto.ts`, `paths.ts`, `classify.ts`, `transport.ts`, `http.ts`, `store.ts`, `fs.ts`
- `server/src/proto.rs`, `ws.rs`, `http.rs`

Where this prompt and the plugin source differ, the plugin source wins.

# Goals

- The CLI is a client for the same server and the same vault as the plugin. A vault must sync between Obsidian devices and CLI devices in both directions.
- After authorization, the CLI runs in the foreground, watches a folder, pushes local changes, and applies remote changes. A change shows on the other side in about one second while both are online.
- Text merges at character level, same as the plugin. No conflict files for text.
- The server stays unable to read content. All encryption happens in the CLI.
- The CLI survives restarts and offline periods. It catches up from stored cursors.
- One static binary. No runtime dependencies.

# Tech stack (fixed)

- Rust, edition 2024, same as the server. Pin the toolchain through the existing `mise.toml`.
- `tokio` runtime.
- `yrs` for the CRDT. Create every `Doc` with UTF-16 offsets (`OffsetKind::Utf16`), because Yjs in the plugin counts UTF-16 units. Add a test with emoji and non-BMP text.
- `tokio-tungstenite` for WebSocket and `reqwest` (rustls, no OpenSSL) for HTTP.
- `notify` (with a debouncer) for folder watching.
- `clap` for the command line.
- Crypto crates that match libsodium output exactly:
  - Argon2id: use `argon2` with the parameters libsodium `crypto_pwhash` uses for the `opslimit` and `memlimit` that the server stores in `GET /vault`. Do not use your own defaults.
  - XChaCha20-Poly1305-IETF: `chacha20poly1305`.
  - `crypto_kdf_derive_from_key` (BLAKE2b based) and `crypto_generichash` (keyed BLAKE2b-256): `blake2`. Match the libsodium construction exactly. Check against `protocol/vectors/crypto.json`.
  - If a pure Rust crate cannot match a libsodium function, use `libsodium-sys-stable` for that one function and explain why in the README.
- `serde`, `serde_json`, `base64`, `sha2`, `hex`, `unicode-normalization` (NFC).
- Local state: SQLite through `rusqlite` (bundled), same as the server. Do not use IndexedDB-like custom files.
- `serde_yaml` or a YAML crate that can read and write what the plugin writes. The frontmatter rules in `models.ts` decide the behavior.

# Commands

```
obsync pair    --server <url> --code <code> [--name <device name>]
obsync unlock  [--passphrase-stdin]
obsync sync    <folder> [--once]
obsync status
obsync history <path>
obsync restore <path> [--version <upto>]
```

- Global option `--config-dir <dir>`. Default is the OS config directory under `obsync/`. Keep one profile per folder: the state is keyed by the absolute folder path.
- `pair`: call `POST /pair`. Store the server URL, device ID, and token. Make the file mode `0600`.
- `unlock`: call `GET /vault`.
  - If the vault is not initialized, ask for a new passphrase twice, make a random salt, derive the key, make `key_check`, and call `PUT /vault`. This matches the first plugin device.
  - If it is initialized, derive the key from the passphrase and the server salt, and verify `key_check`. A wrong passphrase must fail with a clear error and must not store anything.
  - Store the master key in the OS keyring (`keyring` crate). If no keyring exists (headless server), fall back to a file with mode `0600` in the config directory and print one warning. Never store the passphrase.
  - Read the passphrase from a terminal prompt without echo. With `--passphrase-stdin` or the env var `OBSYNC_PASSPHRASE`, read it without a prompt so scripts and services can use it.
- `sync <folder>`: the long-running watcher. Details below. `--once` does a full catch-up in both directions, then exits with code 0 when idle and every local change is acknowledged.
- `status`: print server URL, device name, folder, connection state, last sync time, and the number of files and pending operations. Read from the local state database.
- `history` and `restore`: same as the plugin command "Restore file to an earlier version". `history` lists snapshots with time and size. `restore` applies the chosen version as new edits.
- Exit codes: 0 ok, 1 general error, 2 not paired or not unlocked, 3 wrong passphrase, 4 server unreachable in `--once` mode.
- Logs go to stderr through `tracing`. Default level `info`. Env var `RUST_LOG` changes it. Never log keys, passphrases, tokens, or file content. Log file paths only at `debug`.

# Sync behavior

The CLI is a second implementation of `engine.ts`. Port its behavior, not its code style.

Startup:

1. Open the local state database. Load the master key.
2. Open the WebSocket, send `auth`, wait for `ready`.
3. Pull the file index (`index_pull` with the stored `rev`). Decrypt each `meta`. Build the map of file ID to path.
4. Scan the folder. Compare with the index and with the last known local state (path, size, mtime, content hash). Find files that are new, changed, renamed, or deleted while the CLI was off.
5. For every doc, `pull` from the stored `seq` cursor, apply updates, and push `encodeStateAsUpdate(doc, ackedSV)` for local changes.
6. Write remote results to disk. Then go to live mode.

Live mode:

- Local change (watch event): debounce about 300 ms per path. Read the file. Diff it against the Yjs doc and apply a minimal edit (the same diff method as the plugin, so a small edit stays a small update). Push the update. Update `ackedSV` and the cursor on `ack`.
- Remote change (`update`, `index_entry`): apply to the doc. Write the file to disk with an atomic write (temp file in the same directory, then rename). Keep the file mode. Keep the local mtime sane: set it to the time of the write.
- Self-write filter: the watcher must ignore events that come from the CLI's own writes. Use a content hash plus a short-lived record per path, same idea as "the plugin tags its own writes". A real user edit made right after a CLI write must not get lost. Test this race.
- If a file changes on disk while a remote write for it is in flight, merge: read the disk content again, apply it as a local edit first, then write the merged result.
- Rename detected locally (a delete and a create with the same content hash, or a native rename event): keep the file ID, send an `index_put` with the new path. A rename and a concurrent edit must merge.
- Delete: `index_put` with `deleted = true`. A remote delete removes the local file. Remove empty parent folders that the CLI created. Never remove the root folder.
- Case-insensitive path rule: use `foldPath` and `path_key` exactly as in the protocol. Handle `path_conflict` rejects the same way as the plugin (conflict name `name (conflict <device>).md` for notes and canvases).
- Reconnect: exponential backoff from 1 s to 30 s with jitter. On reconnect do the same steps as startup. Send `ping` every 25 s. Treat a missing `pong` within 10 s as a dead connection.
- Compaction and snapshots: same thresholds as the plugin (200 updates, or 10 updates when the last snapshot is 10 minutes old). Send an encrypted `snapshot`.
- Attachments (blob type): upload the encrypted bytes with `PUT /blob/<sha256 of ciphertext>`. Download with `GET /blob/<hash>`. Check the hash and decrypt. Download all blobs, whether or not a note links to them. Use a bounded number of parallel transfers (default 4). Never hold a whole large file in memory twice.
- Shutdown: on SIGINT or SIGTERM, flush pending local changes, wait for outstanding `ack` messages for up to 5 s, close the socket, and exit with 0.

# File types and merge rules

Use the same classification and the same Yjs layout as the plugin. The data model table in `README.md` is the summary and `models.ts` is the rule.

- `.md`: `body` Y.Text and `fm` Y.Map. Frontmatter edits merge per key. Invalid YAML counts as body text until valid.
- `.canvas`: Y.Map of nodes and edges, one Y.Map per node.
- `.base`, `.yaml`, `.yml`, `.json`: nested Y.Map. A root array of strings is a set.
- Other files: immutable encrypted blob, last writer wins on the path.
- `.obsidian/*`: follow the `.obsidian` rules in `README.md`. Per-device files (`workspace.json`, `workspace-mobile.json`, `workspaces.json`, caches, the plugin's own folder) are never synced. Plugin code sync stays off. Do not implement the `id@version` pin list in the first version. Skip `main.js`, `manifest.json`, `styles.css` of plugins.
- A file that has both plugin and CLI writers must serialize back to the same text the plugin would write, so the two do not fight over formatting. Write golden tests with vectors that you produce from the TypeScript code (see Tests).
- Ignore rules: `.git/`, `.trash/`, `.DS_Store`, `*.tmp`, `*.swp`, `~$*`, and editor temp files. Also support a `.obsyncignore` file in the folder root with gitignore syntax (`ignore` crate). The `.obsyncignore` file does not sync.

# Safety rules

- Never delete or overwrite local data that the CLI did not just replace with synced data.
- First run on a folder that is not empty and has no local state: do a merge. Do not wipe either side. Show a summary (files to upload, files to download, same path on both sides) and ask for confirmation unless `--yes` is given.
- Mass-delete guard: if one sync step would delete more than 20 files or more than 25 percent of the files, stop and ask. In non-interactive mode, stop with an error unless `--allow-mass-delete` is given. A missing folder or an unmounted drive must never look like "delete everything". If the root folder is missing or empty while the index has many files, refuse to start.
- Path safety: reject any path from the server that is absolute, has `..`, or leaves the root after symlink resolution. Do not follow symlinks out of the root. Skip symlinks and say so at `debug`.
- Reject names that the local OS cannot hold (Windows reserved names, trailing dots, invalid characters) with a log line. Do not fail the whole sync.
- Use a lock file in the state directory so two CLI processes do not sync the same folder.
- Limit memory: do not load files larger than a configurable size into a Y.Doc. Treat any `data`, `note`, or `canvas` file above 50 MB as a blob.

# Local state

One SQLite database per folder (WAL mode) in the config directory:

- `files`: file ID, path, type, last disk content hash, mtime, size, deleted flag.
- `docs`: doc ID, encoded Yjs state, `seq` cursor, `ackedSV`.
- `meta`: server index `rev`, device ID, schema version.
- `pending`: operations not yet acknowledged, so a crash loses nothing.

Use transactions. A crash at any point must leave a state that the next start can finish. Add a schema version and a clear error when the version is newer than the CLI knows.

# Repository changes

- `cli/` - the new crate, binary name `obsync`.
- Put code in modules, not one file: `crypto`, `paths`, `classify`, `models`, `codec`, `transport` (WebSocket and HTTP), `engine`, `watcher`, `fs`, `store`, `commands`.
- Share nothing by path-dependency with `server/` unless a tiny shared types crate removes real duplication. A separate crate for the shared protocol types is acceptable. Do not couple the CLI to server internals.
- Add `cli` to CI and to `mise.toml` tasks if tasks exist.
- Add a `docker/` example: a small image or compose service that runs `obsync sync /vault` with a mounted folder, for a headless machine. Add a systemd user unit example in `cli/README.md`.
- Update `README.md`: add the CLI to the parts list, the quick start, and the tests list. Keep the README style (short sentences, ASD-STE100 level).
- Add `cli/README.md` with the command reference, state locations, and the headless setup.

# Tests

Run all tests at the end of the task, not after every step.

Unit tests:
- Crypto and path vectors from `protocol/vectors/*.json`. All must pass without change.
- Frame encode and decode against `frames.json`.
- Model tests: for each file type, the same merge cases as `plugin/test/models.test.ts`.
- UTF-16 offsets with emoji and combining characters.

Cross-implementation tests (most important):
- A script that uses the plugin's TypeScript code to write vectors: a Yjs update, a snapshot, an encrypted envelope, and an encoded frontmatter and JSON doc, for each file type. The Rust tests read those and must decode and apply them. A second set goes the other way: Rust writes, and a TypeScript test reads. Keep the generated files in `protocol/vectors/` and make the script repeatable.

Integration tests (start the real `obsync-server` binary, like the existing tests do):
- Two CLI instances on two temp folders sync every file type, both directions.
- A CLI instance and the real plugin engine (the engine from `plugin/src` run under Node, as in `plugin/test/integration.test.ts`) sync both directions. This proves compatibility.
- Edit while offline on both sides, then reconnect. Both edits survive.
- Rename plus concurrent edit.
- Same path created on both sides while apart: conflict file for notes.
- Restart from the state database after a crash (kill the process during a push).
- Self-write filter: a CLI write does not echo back, and a real edit right after it is not lost.
- Mass-delete guard and the missing-root guard.
- A wrong passphrase fails with exit code 3.
- A check that the server database holds no path and no content (same as the plugin test).
- Large attachment (100 MB) syncs with bounded memory.

# Acceptance

- `cargo build --release` makes one binary `obsync`.
- `cargo test` passes, and the cross-implementation tests pass against the unchanged plugin code.
- Manual check from the README: pair, unlock, `obsync sync ./vault`. Then edit a note in Obsidian with the plugin and see the file change on disk within about one second. Edit the file on disk and see the change in Obsidian within about one second, without a cursor jump.
- `cargo clippy -- -D warnings` and `cargo fmt --check` pass.

# Out of scope

- A GUI, a daemon manager, or a tray icon.
- Remote cursors and awareness. The CLI does not send awareness. It ignores awareness frames.
- Plugin code sync.
- Changes to the server, the protocol, or the plugin.

# Final report

When you finish, write a short report. Use a flat list. Include: what you built, what you did not build, protocol gaps that you found, and the exact commands that you ran to test it.
