# Obsink

Live sync for Obsidian vaults. The server cannot read your vault. All content is encrypted on the device first.

- `plugin/`: the Obsidian plugin (TypeScript, Yjs, CodeMirror 6). It syncs a vault while Obsidian runs. Remote edits show in the open editor.
- `server/`: the relay server (Rust, one static binary). It stores encrypted updates, snapshots, and blobs, and sends each update to the other devices. It cannot read or merge content.
- `cli/`: the command-line client (Rust, one static binary). It syncs a folder without Obsidian, for example on a headless machine.
- `protocol/`: the shared message spec, the test vectors, and the shared Rust crate (`obsink-protocol`) that the server and the CLI use.
- `docker/`: Dockerfile and compose examples for the server and the CLI.

Architecture: `docs/architecture.md`. Threat model: `docs/threat-model.md`.

## What it does

Obsink syncs your Obsidian vault between your devices. You edit a note on one device, and the same note updates on the others. You can also sync a vault to a folder on a headless machine with the CLI.

- A change on one device shows on the others in about one second while they are online.
- Text merges at character level. There are no conflict files for text.
- Each Obsidian file type has its own merge rule.
- The open note stays in the editor. Remote edits arrive as editor transactions. The cursor does not jump. Remote cursors show.
- Every file has a file ID. A rename changes the path on that ID. A rename and a concurrent edit merge.
- Link rewrites that Obsidian makes after a rename are normal edits to other notes. A remote rename uses `vault.rename`, not the link-updating rename, so the rewrite is not done twice.
- Every device downloads every file. A new or changed file downloads at once.

## Quick start

1. Start the server:
   ```
   mise run backend
   ```
   It prints a pairing code on start. For another code run `mise run backend:pair`.
   A Pocket ID setup for OIDC login is available for the dev environment.
2. Build and install the plugin:
   ```
   cd plugin
   npm install
   npm run build
   mkdir -p <vault>/.obsidian/plugins/obsink
   cp main.js manifest.json <vault>/.obsidian/plugins/obsink/
   ```
3. In Obsidian, enable "Obsink" in the community plugins list.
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
mise run cli pair --server http://127.0.0.1:8787 --code <pairing code>
mise run cli unlock
mise run cli sync ./vault
```

With OIDC, use `mise run cli login --server <url>` in place of `pair`.

Use the same passphrase as on your other devices. Edit a note in Obsidian and the file changes on disk in about one second. Edit the file on disk and the note changes in Obsidian.

## Configuration

Server settings, all environment variables:

| Name | Default | Meaning |
|---|---|---|
| `OBSINK_BIND` | `127.0.0.1:8787` | listen address |
| `OBSINK_DATA` | `./data` | holds `sync.db` and `blobs/` |
| `OBSINK_BLOB_RETENTION_DAYS` | `30` | age at which an unreferenced blob is deleted |
| `OBSINK_GC_INTERVAL_SECS` | `3600` | time between garbage collection runs |
| `OBSINK_MAX_BLOB_MB` | `256` | largest accepted blob |
| `OBSINK_SNAPSHOT_RETENTION` | `20` | snapshots kept per doc |
| `OBSINK_SESSION_TTL_SECS` | `3600` | session lifetime |
| `OBSINK_AUTH_DEVICE_KEY` | `true` | `false` turns off pairing and device-key login |
| `OBSINK_OIDC_ISSUER` | none | IdP issuer URL. OIDC login is on when this is set |
| `OBSINK_OIDC_CLIENT_ID` | none | OAuth client ID of the plugin and the CLI. Needed for OIDC |
| `OBSINK_OIDC_AUDIENCE` | the client ID | `aud` value that access tokens must contain |
| `OBSINK_OIDC_SCOPES` | `openid offline_access` | scopes that clients ask for |
| `OBSINK_OIDC_ALLOWED_SUBS` | none | comma-separated `sub` values that may log in |

The server refuses to start when OIDC is on and `OBSINK_OIDC_ALLOWED_SUBS` is empty, or when both login methods are off.

## Install the plugin

1. Build:
   ```
   cd plugin
   npm install
   npm run build
   ```
2. Copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/obsink/`.
3. Enable "Obsink" in Obsidian.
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
