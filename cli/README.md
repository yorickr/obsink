# obsync

`obsync` is a command-line client for the Obsidian live sync server. It syncs one folder. It does the same work as the Obsidian plugin, but it has no Obsidian and no editor.

- It watches the folder, pushes local changes, and writes remote changes to disk.
- A vault syncs in both directions between Obsidian devices and CLI devices.
- All encryption happens in the CLI. The server cannot read your files.
- It is one static binary. It has no runtime dependencies.

## Build

```
cd cli
cargo build --release
```

The binary is `target/release/obsync`. The toolchain is pinned in `../mise.toml`.

## Quick start

```
obsync pair --server https://sync.example.com --code ABCDE-12345 --name laptop
obsync unlock
obsync sync ./vault
```

Or, when the server uses OpenID Connect:

```
obsync login --server https://sync.example.com --name laptop
obsync unlock
obsync sync ./vault
```

1. `pair` needs the pairing code from the server. `login` needs an account at the server's identity provider (IdP).
2. `unlock` asks for the passphrase. The first device sets it. Use the same passphrase on every device.
3. `sync` runs in the foreground. Stop it with Ctrl+C. It flushes pending changes first.

## Commands

Global option: `--config-dir <dir>`. The default is the OS config directory under `obsync/`.

| Command | What it does |
|---|---|
| `obsync pair --server <url> --code <code> [--name <device name>]` | Makes a P-256 device key and calls `POST /pair` with the public key. Stores the server URL and device ID in `pairing.json`, and the private key in the keyring. |
| `obsync login --server <url> [--name <device name>]` | Reads `GET /auth/config` and logs in at the IdP. Stores the IdP settings in `pairing.json`, and the refresh token in the keyring. |
| `obsync unlock [--passphrase-stdin]` | Calls `GET /vault`. On a new vault it asks twice for a passphrase, makes a salt and a key check, and calls `PUT /vault`. On an existing vault it derives the key and checks it. A wrong passphrase stores nothing. |
| `obsync sync <folder> [--once] [--yes] [--allow-mass-delete] [--parallel N]` | Syncs the folder. `--once` catches up in both directions and exits when idle. |
| `obsync status [folder]` | Prints server, device, login method, folder, connection state, last sync time, file count, and pending operations. It reads the local state database. |
| `obsync history <path>` | Lists the saved versions of a file with time and size. |
| `obsync restore <path> [--version <upto>]` | Applies an earlier version as new edits. The default is the newest version. Other devices get it as a normal change. |

`history` and `restore` take the path of a file inside a synced folder.

### Sessions

`unlock`, `sync`, `history` and `restore` log in to the server and get a session. The session lasts one hour by default. About 60 s before it ends, `sync` logs in again and sends the new session on the open WebSocket. The connection stays open.

- Device key: the CLI signs a one-time nonce from the server.
- OIDC: the CLI trades the refresh token at the IdP for an access token, and sends it to the server. A rotated refresh token replaces the stored one.
- If the server or the IdP refuses the login, the CLI stops with exit code 2. Run `obsync pair` or `obsync login` again.

### `obsync login` and the IdP

- If the IdP discovery document has `device_authorization_endpoint`, the CLI uses the device grant (RFC 8628). It prints a URL and a code. Open the URL on any device and enter the code. The CLI polls until you approve.
- Else it uses the authorization code flow with PKCE and a loopback redirect `http://127.0.0.1:<random port>/callback`. It prints the URL and tries to open a browser.

IdP client settings:

- A public client (no secret) with the client ID that the server sets in `OBSYNC_OIDC_CLIENT_ID`.
- The device authorization grant, or the redirect URI `http://127.0.0.1/callback` with any port.
- Refresh tokens. The default scopes are `openid offline_access`.
- JWT access tokens with the server's audience. See the server settings in `../README.md`.
- Your `sub` must be in the server's `OBSYNC_OIDC_ALLOWED_SUBS`.

The passphrase comes from a terminal prompt without echo. With `--passphrase-stdin` or the environment variable `OBSYNC_PASSPHRASE` there is no prompt. This works for scripts and services.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | general error, or a safety guard stopped the sync |
| 2 | not paired, not unlocked, or the login was refused |
| 3 | wrong passphrase |
| 4 | server unreachable in `--once` mode |

### Logs

Logs go to stderr. The default level is `info`. Set `RUST_LOG`, for example `RUST_LOG=obsync=debug`. The CLI never logs keys, passphrases, sessions, tokens, or file content. File paths appear only at `debug`.

## Safety rules

- First run on a folder with files and no state: the CLI shows how many files it will upload, download, and find on both sides. It asks for confirmation. `--yes` skips the question. Without a terminal and without `--yes` it stops.
- Mass-delete guard: if one sync step deletes more than 20 files, or more than 25 percent of the files (when more than 5 files), it stops and asks. Without a terminal it stops with exit code 1. `--allow-mass-delete` allows it. The guard also covers deletes that come from other devices.
- A missing folder, or an empty folder while files are known, stops the CLI. An unmounted drive never looks like "delete everything".
- A path from the server must stay inside the folder. Absolute paths, `..`, and symlinks that leave the folder are rejected.
- Symlinks are skipped. Names that Windows cannot hold are rejected with a log line. The sync goes on.
- A lock file in the state folder stops two CLI processes from syncing the same folder.
- Files that are not valid UTF-8 are not synced as notes, and the CLI never overwrites them.
- A `data`, `note`, or `canvas` file above 50 MB syncs as a blob.

## What syncs

The CLI uses the same rules as the plugin.

| File | Rule |
|---|---|
| `.md` | characters in the body, keys in the frontmatter |
| `.canvas` | per node, per field |
| `.base`, `.yaml`, `.yml`, `.json` | per key. A root array of strings is a set |
| other files | encrypted blob, last writer wins. The CLI downloads all blobs |
| `.obsidian/*.json`, themes, snippets, plugin `data.json` | as in the plugin |

Never synced: `.obsidian/workspace.json`, `workspace-mobile.json`, `workspaces.json`, caches, plugin code (`main.js`, `manifest.json`, `styles.css`), the plugin's own folder, `.git/`, `.trash/`, `.DS_Store`, `*.tmp`, `*.swp`, `~$*`, and editor temp files.

Add a `.obsyncignore` file in the folder root for more rules. It uses gitignore syntax. It does not sync.

### Frontmatter and YAML

`yaml-splice` edits YAML in place. It keeps comments, quoting, key order, and layout for keys that did not change. It writes new values the way the npm `yaml` package does.

One difference from the plugin: the plugin rewrites the whole YAML block when one key changes. For example it turns `tags: [a, b]` into `tags: [ a, b ]`. The CLI changes only the bytes of the changed key. Values and comments are the same. The text of untouched lines can differ.

## State and config

| Path | Content |
|---|---|
| `<config>/pairing.json` | server URL, device ID, device name, login method, IdP settings. Mode `0600` |
| OS keyring | the master key, and the device key or the refresh token |
| `<config>/master.key` | the master key, only when no keyring exists. Mode `0600`. The CLI prints one warning |
| `<config>/device.key` | the device private key (`pair`), only when no keyring exists. Mode `0600` |
| `<config>/refresh.token` | the IdP refresh token (`login`), only when no keyring exists. Mode `0600` |
| `<config>/state/<id>/state.db` | SQLite state for one folder (WAL mode) |
| `<config>/state/<id>/lock` | lock file |
| `<config>/state/<id>/folder.txt` | the absolute folder path of this profile |

`<id>` comes from the absolute folder path. There is one profile per folder. The CLI never stores the passphrase.

The state database has these tables: `files` (ID, path, type, content hash, mtime, size, deleted), `docs` (Yjs state, `seq` cursor, `ackedSV`), `meta` (index `rev`, schema version, device values), `pending` (operations that the server has not acknowledged), and `dirs` (folders that the CLI made). The CLI stops with a clear error when the schema is newer than it knows.

Set `OBSYNC_NO_KEYRING=1` to skip the OS keyring.

## Headless setup

A server has no keyring. The CLI then keeps the keys in files with mode `0600`.

```
obsync --config-dir /var/lib/obsync pair --server https://sync.example.com --code ABCDE-12345 --name nas
echo "my passphrase" | obsync --config-dir /var/lib/obsync unlock --passphrase-stdin
obsync --config-dir /var/lib/obsync sync /srv/vault --yes
```

### systemd user unit

Save as `~/.config/systemd/user/obsync.service`:

```
[Unit]
Description=obsync folder sync
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=%h/.local/bin/obsync sync %h/vault --yes
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

Then run:

```
systemctl --user daemon-reload
systemctl --user enable --now obsync.service
journalctl --user -u obsync.service -f
```

Run `obsync pair` (or `obsync login`) and `obsync unlock` once before you start the unit. To run it without a login session: `loginctl enable-linger $USER`.

### Docker

`docker/Dockerfile.cli` and `docker/compose.cli.yaml` run `obsync sync /vault` with a mounted folder. The first start pairs and unlocks with `OBSYNC_SERVER`, `OBSYNC_PAIRING_CODE`, and `OBSYNC_PASSPHRASE`. The config lives in the `/config` volume, so later starts need no pairing code. Remove the pairing code and the passphrase from the environment after the first start.

```
docker compose -f docker/compose.cli.yaml up -d --build
```

## Crypto

All crypto crates are pure Rust. They match libsodium byte for byte. The vectors in `../protocol/vectors/crypto.json` pass without change. `libsodium-sys` is not needed.

- Argon2id: `argon2`, with the `opslimit` and `memlimit` that the server stores. Version 1.3, one lane, 32 bytes of output. The memory cost is `memlimit / 1024` KiB, as in `crypto_pwhash`.
- XChaCha20-Poly1305-IETF: `chacha20poly1305`.
- `crypto_kdf_derive_from_key`: BLAKE2b with the master key as key, the sub key ID as salt (8 bytes, little endian), and the context `obsyncv1` as personalisation. It uses `blake2`.
- `crypto_generichash`: keyed BLAKE2b-256 from `blake2`.

## Tests

```
cargo test
```

- Unit tests: crypto and path vectors, frame vectors, classification, UTF-16 offsets with emoji and combining characters, the state database.
- `tests/vectors.rs`: reads `../protocol/vectors/models.json`. The plugin code wrote that file. Rust must decode and render it. Run `OBSYNC_WRITE_VECTORS=1 cargo test --test vectors write_rust` to write `rust-models.json`. `plugin/test/rust-vectors.test.ts` reads that file in TypeScript.
- `tests/integration.rs`: starts the real `obsync-server` and the real `obsync` binary. It covers two CLI devices, every file type, offline edits, rename plus edit, same-path conflicts, kill and restart, the self-write filter, the guards, exit codes, the server database check, history and restore, and a 100 MB attachment with a memory limit.

The integration tests need the server binary. They run `cargo build` in `../server` if `server/target/debug/obsync-server` is missing. Set `OBSYNC_SERVER_BIN` to use another binary.

Regenerate the vectors from the plugin code:

```
cd plugin && node scripts/gen-model-vectors.mjs
```
