# Obsidian live sync

Live sync for Obsidian vaults. It has two parts:

- `plugin/` is the Obsidian plugin (TypeScript, Yjs, CodeMirror 6).
- `server/` is the relay server (Rust, one static binary).
- `cli/` is the command-line client (Rust, one static binary). It syncs a folder without Obsidian.
- `protocol/` holds the shared message spec and test vectors. It also holds the shared Rust crate (`obsync-protocol`) that the server and the CLI use.
- `docker/` holds the Dockerfile and a compose example with Caddy. It also has an example that runs the CLI.

The server cannot read your vault. All content is encrypted on the device first.

## What it does

- A change on one device shows on the others in about one second while they are online.
- Text merges at character level. There are no conflict files for text.
- Each Obsidian file type has its own merge rule.
- The open note stays in the editor. Remote edits arrive as editor transactions. The cursor does not jump. Remote cursors show.
- Closed notes are written through the Obsidian vault API (`vault.process`, `vault.create`, `vault.rename`).
- The plugin tags its own writes and ignores the modify events they raise.

| File | Data model | Merge rule |
|---|---|---|
| `.md` | `body` Y.Text plus `fm` Y.Map | characters in the body, keys in the frontmatter |
| `.canvas` | Y.Map of nodes and edges, one Y.Map per node | per node, per field |
| `.base`, `.yaml`, `.yml`, `.json` | nested Y.Map | per key. A root array of strings is a set |
| other files | immutable encrypted blob, SHA-256 of the ciphertext | last writer wins on the path |
| `.obsidian/*.json`, `data.json` | same as JSON data | per key |

- Every file has a file ID. A rename changes the path on that ID. A rename and a concurrent edit merge.
- Link rewrites that Obsidian makes after a rename are normal edits to other notes. A remote rename uses `vault.rename`, not the link-updating rename, so the rewrite is not done twice.
- Attachments download on demand. A new attachment is fetched when a note links to it. An attachment that already exists on the device updates at once.

### `.obsidian`

- Shared, merged per key: `appearance.json`, `app.json`, `hotkeys.json`, `core-plugins.json`, `community-plugins.json`, other top-level JSON, themes, CSS snippets, plugin `data.json`.
- Per device, never synced: `workspace.json`, `workspace-mobile.json`, `workspaces.json`, caches, and this plugin's own folder.
- Plugin code (`main.js`, `manifest.json`, `styles.css`): off by default. When on, only plugins listed as `id@version` in the settings are synced. The sender needs a local `manifest.json` with that version. The receiver applies code only if the remote `manifest.json` has the pinned version.

## Architecture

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
- Clients are told about live updates through a broadcast of every accepted update to all other connections.
- Garbage collection removes blobs that no live index entry references, after `OBSYNC_BLOB_RETENTION_DAYS` days.
- Full message list: `protocol/PROTOCOL.md`. Test vectors: `protocol/vectors/`.

### Paths on the server

The server sees no paths. The index entry has an encrypted `meta` field with the path and a `path_key`. The `path_key` is a keyed BLAKE2b hash of the case-folded, NFC-normalised path. The server keeps `path_key` unique among live files. This gives the same case-insensitive path rule on Windows, macOS, and Linux without the server learning any name.

### Conflicts on paths

- Two devices create the same path while apart: for notes and canvases both files are kept. One gets the name `name (conflict <device>).md`. For other types the files merge by key, or the newer blob wins.
- A rename onto a taken path gets the same conflict name.

### Version history

- The server keeps the newest 20 snapshots per doc (`OBSYNC_SNAPSHOT_RETENTION`).
- A client makes a snapshot after 200 updates, or after 10 updates when the last snapshot is 10 minutes old.
- Command "Restore file to an earlier version" lists the snapshots. The chosen version is applied as new edits, so other devices receive it as a normal change.

## Threat model

Protects against:

- A server operator, a host, or a backup thief who reads the database or the blob folder. They see ciphertext, file IDs, file types, update sizes and times, and the number of devices.
- A network attacker. Use HTTPS. Content is encrypted even without it.
- A tampered update or blob. XChaCha20-Poly1305 rejects it. The AAD binds the data to its kind and ID.

Does not protect against:

- A malicious server that drops, delays, or replays old updates. Clients cannot prove that the log is complete.
- Traffic analysis. The server sees when a file changes and how large the change is.
- A stolen unlocked device. The master key is in the device's local storage.
- A weak passphrase. Argon2id (libsodium interactive limits) slows guessing, but a guessable passphrase is still guessable. The server holds the salt and a key check value, so an attacker with the database can guess offline.
- A lost passphrase. There is no recovery.
- A stolen device key or refresh token. Revoke the device (`obsync-server devices revoke <id>`), or remove the user at the IdP or from `OBSYNC_OIDC_ALLOWED_SUBS`.
- A compromised IdP, when OIDC is on. The IdP decides who is a user in the allowlist.

Login:

- There is no long-lived token. A device logs in and gets a session. A session lasts `OBSYNC_SESSION_TTL_SECS` (default 1 hour). The server keeps sessions in memory only.
- Device key: each device makes its own P-256 key. The plugin key is a non-extractable WebCrypto key in IndexedDB. The CLI key is in the OS keyring, or in a `0600` file. The device signs a one-time server nonce to log in. The server stores only the public key.
- OIDC: the device logs in at your identity provider. The server accepts the IdP's JWT access token with the configured issuer, audience and `sub` allowlist. The device keeps only the refresh token.
- The server database holds no secret that can log in: no token, no session, no private key.
- Pairing codes last 15 minutes, work once, and the server clears all codes after 10 wrong tries.
- A revoked device loses its sessions at its next request. An OIDC user removed at the IdP or from the allowlist loses access at the next session login, so within the session lifetime.

Crypto:

- Key: Argon2id of the passphrase with a random vault salt. The key never goes to the server.
- Subkeys from `crypto_kdf_derive_from_key`: one for content, one for path keys.
- Every update, snapshot, blob, index entry meta, and awareness message is `0x01 || nonce(24) || XChaCha20-Poly1305(...)`.
- The plugin uses `libsodium-wrappers-sumo`, because Argon2 is not in the standard build.

## Quick start

1. Start the server:
   ```
   cd server
   cargo build --release
   OBSYNC_DATA=./data OBSYNC_BIND=127.0.0.1:8787 ./target/release/obsync-server
   ```
   It prints a pairing code on start. For another code run `./target/release/obsync-server pairing-code`.
   For OIDC login, set the `OBSYNC_OIDC_*` variables (see "Self-hosting").
   With Docker: `docker compose -f docker/compose.yaml up -d --build`, then `docker compose -f docker/compose.yaml logs obsync` for the code.
2. Build and install the plugin:
   ```
   cd plugin
   npm install
   npm run build
   mkdir -p <vault>/.obsidian/plugins/live-vault-sync
   cp main.js manifest.json <vault>/.obsidian/plugins/live-vault-sync/
   ```
3. In Obsidian, enable "Live Vault Sync" in the community plugins list.
4. In the plugin settings:
   - Enter the server URL, for example `http://127.0.0.1:8787` for a local server.
   - The settings tab reads the login methods from the server.
   - Device key: enter the pairing code and press "Pair with code".
   - OIDC: press "Log in with <IdP host>". Log in in the browser. The browser returns to Obsidian.
   - Enter a passphrase and press "Unlock and start sync". The first device sets the passphrase. Use the same one on every other device.

Use https for a remote server. Mobile can block plain `http` and `ws`.

### Command-line client

The CLI syncs a folder on a machine without Obsidian. It uses the same server and the same vault as the plugin.

```
cd cli
cargo build --release
./target/release/obsync pair --server http://127.0.0.1:8787 --code <pairing code>
./target/release/obsync unlock
./target/release/obsync sync ./vault
```

With OIDC, use `obsync login --server <url>` in place of `obsync pair`.

Use the same passphrase as on your other devices. Edit a note in Obsidian and the file changes on disk in about one second. Edit the file on disk and the note changes in Obsidian. See `cli/README.md` for all commands, the headless setup, and a systemd unit.

## Self-hosting

1. Get a host with Docker and a DNS name.
2. Put the DNS name in `docker/Caddyfile`.
3. Start it:
   ```
   docker compose -f docker/compose.yaml up -d --build
   ```
4. Read the pairing code: `docker compose -f docker/compose.yaml logs obsync`.
5. Make another code at any time: `docker compose -f docker/compose.yaml exec obsync /obsync-server pairing-code`.

Without Docker:

```
cd server
cargo build --release
OBSYNC_DATA=/var/lib/obsync OBSYNC_BIND=127.0.0.1:8787 ./target/release/obsync-server
```

Put Caddy in front: `reverse_proxy 127.0.0.1:8787`. Caddy proxies WebSockets by default.

Settings, all environment variables:

| Name | Default | Meaning |
|---|---|---|
| `OBSYNC_BIND` | `127.0.0.1:8787` | listen address |
| `OBSYNC_DATA` | `./data` | holds `sync.db` and `blobs/` |
| `OBSYNC_BLOB_RETENTION_DAYS` | `30` | age at which an unreferenced blob is deleted |
| `OBSYNC_GC_INTERVAL_SECS` | `3600` | time between garbage collection runs |
| `OBSYNC_MAX_BLOB_MB` | `256` | largest accepted blob |
| `OBSYNC_SNAPSHOT_RETENTION` | `20` | snapshots kept per doc |
| `OBSYNC_SESSION_TTL_SECS` | `3600` | session lifetime |
| `OBSYNC_AUTH_DEVICE_KEY` | `true` | `false` turns off pairing and device-key login |
| `OBSYNC_OIDC_ISSUER` | none | IdP issuer URL. OIDC login is on when this is set |
| `OBSYNC_OIDC_CLIENT_ID` | none | OAuth client ID of the plugin and the CLI. Needed for OIDC |
| `OBSYNC_OIDC_AUDIENCE` | the client ID | `aud` value that access tokens must contain |
| `OBSYNC_OIDC_SCOPES` | `openid offline_access` | scopes that clients ask for |
| `OBSYNC_OIDC_ALLOWED_SUBS` | none | comma-separated `sub` values that may log in |

The server refuses to start when OIDC is on and `OBSYNC_OIDC_ALLOWED_SUBS` is empty, or when both login methods are off.

### OIDC

1. Make a public OAuth client at your IdP (no client secret). Allow:
   - the authorization code flow with PKCE S256, with the redirect URI `obsidian://live-vault-sync/oauth` (plugin)
   - the device authorization grant (CLI). If the IdP has no device grant, allow the loopback redirect `http://127.0.0.1/callback` with any port.
   - refresh tokens (`offline_access`).
2. The IdP must issue JWT access tokens, signed with `RS256`, `ES256` or `EdDSA`, with the configured audience in `aud`. The server does not accept opaque access tokens.
3. Find the `sub` of each user and put it in `OBSYNC_OIDC_ALLOWED_SUBS`.
4. Set `OBSYNC_OIDC_ISSUER` and `OBSYNC_OIDC_CLIENT_ID`. The server reads the IdP discovery document at start.

### Devices

```
obsync-server devices list
obsync-server devices revoke <id>
```

- `list` prints the ID, name, created time and login method of each device.
- `revoke` deletes the device. Its sessions stop at the next request, also on an open WebSocket.
- With Docker: `docker compose -f docker/compose.yaml exec obsync /obsync-server devices list`.

Back up the whole `OBSYNC_DATA` folder.

## Install the plugin

1. Build:
   ```
   cd plugin
   npm install
   npm run build
   ```
2. Copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/live-vault-sync/`.
3. Enable "Live Vault Sync" in Obsidian.
4. In its settings: enter the server URL. Then pair with a code, or log in with the IdP.
5. Enter the passphrase. The first device sets it. Use the same one on every other device.

The status bar shows: connected, syncing, offline, or error. "error: log in again" means the IdP refused the refresh token. Press the login button in the settings.

## Limits

- Mobile cannot sync in the background. Sync runs while Obsidian is in the foreground. On resume the plugin reconnects and catches up from the log.
- YAML frontmatter comments and layout stay for keys that did not change. A changed key is rewritten. Spacing before an inline comment is normalised.
- Frontmatter with invalid YAML counts as body text until it is valid.
- Frontmatter and JSON arrays (except root string arrays) are one value. Two devices that change the same array at once keep one of the two.
- Canvas node stacking order follows the order of the last file on each device. New nodes sort by ID.
- Updates to a note that has an open editor are not read from disk. The editor is the source. The disk copy follows when Obsidian saves.
- The server can see how many devices exist and the type of each file (note, canvas, data, blob, config).
- Version history has the granularity of snapshots, not single keystrokes.

## Manual check of both login methods

1. Start the server with device keys and OIDC on:
   ```
   OBSYNC_DATA=./data OBSYNC_OIDC_ISSUER=<issuer> OBSYNC_OIDC_CLIENT_ID=<client id> \
   OBSYNC_OIDC_ALLOWED_SUBS=<your sub> ./target/release/obsync-server
   ```
2. Plugin device 1: enter the server URL, enter the pairing code, press "Pair with code", then unlock.
3. Plugin device 2: enter the server URL, press "Log in with <IdP host>", log in in the browser, then unlock.
4. CLI device: `obsync login --server <url>`, follow the printed steps, then `obsync unlock` and `obsync sync ./vault`.
5. Run `obsync-server devices list`. It shows three devices: one `device_key`, two `oidc`.
6. Edit a note on each device. The change shows on the two other devices.

## Local OIDC test with Pocket ID

`mise run backend` starts the server with Pocket ID as a local IdP (`docker/compose.oidc.yaml`).

1. Start the backend:
   ```
   mise run backend
   ```
   `docker/oidc-seed.sh` makes the public client `obsync` and the user `dev` in Pocket ID. It writes the `sub` of `dev` to `docker/oidc.env`. It prints a one-time login link for `dev`, valid for 1 hour.
2. Open the link to log in to Pocket ID as `dev`. For a new link, run `docker/oidc-seed.sh`.
3. CLI:
   ```
   mise run cli login --server http://127.0.0.1:8787 --name laptop
   mise run cli unlock
   mise run cli sync ./vault
   ```
   `login` prints a URL and a code. Open the URL in the browser where `dev` is logged in, and approve the code.
4. Plugin: enter the server URL `http://127.0.0.1:8787` and press "Log in with localhost".
5. Stop the backend: `mise run backend:down`. The Pocket ID data stays in the `pocket-id-data` volume.

The server shares the network of Pocket ID, so the issuer URL `http://localhost:1411` is the same in the container and in the browser. Caddy cannot reach `obsync` in this setup.

## Tests

```
cd protocol && cargo test --features testkit
cd server && cargo test
cd cli && cargo test
cd plugin && npm install && npm test
```

- `protocol/`: round trip of the frame vectors, index entry checks, and the `auth.json` signature vectors.

- `server/`: unit tests for the database. Integration tests start the real binary and use two `yrs` clients, a reconnect, compaction, blobs, and path conflicts. They also cover device-key login, nonce reuse and expiry, session expiry and `reauth`, revoke, and OIDC against a mock issuer.
- `server/examples/mock_issuer.rs`: a mock OIDC issuer for the tests of all three parts. `cargo build --examples` builds it.
- `plugin/test/models.test.ts`: merge rules for each file type, and the path vectors.
- `plugin/test/crypto.test.ts`: crypto vectors, tamper checks.
- `plugin/test/auth.test.ts`: the `auth.json` signature vectors with WebCrypto.
- `plugin/test/editor.test.ts`: the CodeMirror binding in jsdom.
- `plugin/test/integration.test.ts`: two engines against the real server with encryption. It covers every file type, rename plus edit, reconnect after offline edits, restart from IndexedDB, same-path creation, compaction, history, and a check that the SQLite dump holds no path or content.

- `cli/`: unit tests for crypto, paths, classification, and the state database. `cli/tests/vectors.rs` decodes the vectors that the plugin code wrote (`protocol/vectors/models.json`). `cli/tests/integration.rs` starts the real server and the real `obsync` binary. It covers all file types, offline edits, rename plus edit, same-path conflicts, kill and restart, the self-write filter, the delete guards, exit codes, the server database check, history and restore, and a 100 MB attachment with a memory limit.
- `plugin/test/rust-vectors.test.ts`: reads the updates that the CLI wrote (`protocol/vectors/rust-models.json`).
- `plugin/test/cli-interop.test.ts`: the plugin engine and the real `obsync` binary sync both ways against one server.

Regenerate the cross-implementation vectors:

```
cd plugin && node scripts/gen-model-vectors.mjs
cd cli && OBSYNC_WRITE_VECTORS=1 cargo test --test vectors write_rust
cd protocol && OBSYNC_WRITE_VECTORS=1 cargo test --test auth_vectors write_auth
```

The plugin integration test needs the server binary. It runs `cargo build` if `server/target/debug/obsync-server` is missing. Set `OBSYNC_SERVER_BIN` to use another binary. The CLI interop test needs the CLI binary. It runs `cargo build` in `cli/` if `cli/target/debug/obsync` is missing. Set `OBSYNC_CLI_BIN` to use another binary.

The toolchain versions are pinned in `mise.toml`.
