# Obsink

Live sync for Obsidian vaults. The server cannot read your vault. All content is encrypted on the device first.

## What it does

Obsink syncs your Obsidian vault between your devices. You edit a note on one device, and the same note updates on the others. You can also sync a vault to a folder on a headless machine with the CLI.

- A change on one device shows on the others in about one second while they are online.
- Text merges at character level. There are no conflict files for text.
- Each Obsidian file type has its own merge rule.
- The open note stays in the editor. Remote edits arrive as editor transactions. The cursor does not jump. Remote cursors show.
- Every file has a file ID. A rename changes the path on that ID. A rename and a concurrent edit merge.
- Link rewrites that Obsidian makes after a rename are normal edits to other notes. A remote rename uses `vault.rename`, not the link-updating rename, so the rewrite is not done twice.
- A sync does not delete or overwrite a local edit that has not synced. A note with such an edit stays on disk when another device deletes it, and syncs again as a new file. An attachment with such an edit becomes `name (conflict <device>).ext` when another device changed it. You choose in the conflict dialog.
- Every device downloads every file on the sync allowlist. A new or changed file downloads at once. Exception: a device downloads the code of a community plugin only when "Install and update plugins from other devices" is on and the plugin runs on that device. With the toggle on, a device uploads the code of all installed plugins, but only when the server has no copy or an older `version`. `obsink-plugins.json` in the config folder lists the plugins that run on all devices. Each device can override a plugin with "Always on here" or "Always off here".

## Quick start

1. Start the server:
   ```
   mise run backend
   ```
   It prints a pairing code on start. For another code run `mise run backend:pair`.
   A Pocket ID setup for OIDC login is available for the dev environment.
2. Build and install the plugin:
   ```
   mise run install <vault>
   ```
3. In Obsidian, enable "Obsink" in the community plugins list.
4. In the plugin settings:
   - Enter the server URL, for example `http://127.0.0.1:8787` for a local server.
   - The settings tab reads the login methods from the server.
   - Device key: enter the pairing code and press "Pair with code".
   - OIDC: press "Log in with <IdP host>". Log in in the browser. The browser returns to Obsidian.
   - Enter a passphrase and press "Unlock and start sync". The first device sets the passphrase. Use the same one on every other device.

The status bar shows: connected, syncing, syncing N files, N unsynced, synced HH:MM, N files failed, paused, offline, or error. "error: log in again" means the IdP refused the refresh token. Press the login button in the settings.

The plugin asks before it deletes many files in one step. The thresholds are the `massDelete` keys in `obsink-settings.json`. The "Synced settings" section of the plugin shows them (defaults: more than 20 files, or more than 5 files and more than 25%). This holds for deletes it found on disk and for deletes from the server. Deletes that arrive while connected count together when less than half a second is between them. If you refuse, the status shows "error: stopped: mass delete" and sync stops. To continue, run Pause sync, then Resume sync, or restart Obsidian.

A note or attachment that fails to write or upload does not stop the sync. It is tried again at the next connect, and shows in "Show sync activity" and in "Resolve sync conflicts". There you can press "Try again". For a name that Obsidian refuses, you can also press "Rename", which renames the file on all devices.

Other controls:

- Pause sync (command or settings button): stops sync on this device. It stays stopped after a restart.
- Resume sync (command or settings button): starts sync again.
- Reset sync state (settings, "Danger zone"): deletes the local sync state and uploads the whole vault again. It keeps the pairing and the passphrase.
- Download vault from server (settings, "Danger zone"): moves the synced files in the vault to the system trash, deletes the local sync state and downloads the vault from the server. It keeps the pairing and the passphrase.
- Forget this device (settings, "Danger zone"): stops sync and deletes the pairing and the passphrase from this device.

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
| `OBSINK_BLOB_RETENTION_DAYS` | `30` | age at which garbage collection deletes an unreferenced blob. It never deletes a blob younger than 1 hour |
| `OBSINK_GC_INTERVAL_SECS` | `3600` | time between garbage collection runs |
| `OBSINK_SNAPSHOT_RETENTION` | `20` | snapshots kept per doc |
| `OBSINK_AUDIT_RETENTION_DAYS` | `7` | age at which an audit log row is deleted |
| `OBSINK_AUDIT_MAX_ROWS` | `100000` | audit log rows kept. The oldest go first |
| `OBSINK_SESSION_TTL_SECS` | `3600` | session lifetime |
| `OBSINK_PAIRING_TTL_SECS` | `900` | lifetime of a pairing code |
| `OBSINK_MAX_FRAME_MIB` | `64` | largest WebSocket frame and message |
| `OBSINK_AUDIT_MAX_PAGE` | `5000` | most audit log rows in one answer |
| `OBSINK_MAX_QUEUED_EVENTS` | `1000` | events queued for one connection before the server closes it |
| `OBSINK_MAX_CHALLENGES` | `10000` | open login challenges. The oldest goes first |
| `OBSINK_CHALLENGE_TTL_SECS` | `30` | lifetime of a login challenge |
| `OBSINK_AUTH_DEVICE_KEY` | `true` | `false` turns off pairing and device-key login |
| `OBSINK_OIDC_ISSUER` | none | IdP issuer URL. OIDC login is on when this is set |
| `OBSINK_OIDC_CLIENT_ID` | none | OAuth client ID of the plugin and the CLI. Needed for OIDC |
| `OBSINK_OIDC_AUDIENCE` | the client ID | `aud` value that access tokens must contain |
| `OBSINK_OIDC_SCOPES` | `openid offline_access` | scopes that clients ask for |
| `OBSINK_OIDC_ALLOWED_SUBS` | none | comma-separated `sub` values that may log in |

To restore a backup, stop the server and run `obsink-server restore <backup-dir>`. The directory holds `sync.db` and `blobs/`. Clients then pull the whole index again and send the local files that the restored index lacks.

The server refuses to start when OIDC is on and `OBSINK_OIDC_ALLOWED_SUBS` is empty, or when both login methods are off.

Client settings, for each device. A value below 1, or one that is not a whole number, gives the default.

| CLI variable | Plugin setting | Default | Meaning |
|---|---|---|---|
| `OBSINK_COMPACT_AFTER` | Compaction threshold | `200` | updates of a note before the device makes a snapshot |
| `OBSINK_PULL_BATCH` | Pull batch | `24` | notes that the device pulls at the same time |

Synced settings, for all devices, are in `obsink-settings.json` in the config folder (`.obsidian`, or the folder that you set in Obsidian). Change them in the "Synced settings" section of the plugin settings. The CLI only reads the file.

| Key | Default | Meaning |
|---|---|---|
| `largeFileLimitMiB` | `10` | large file limit in MiB, from 1 to 255 |
| `allowlist` | see below | path patterns of the files that sync. The syntax is in `protocol/PROTOCOL.md` |
| `massDelete.fileCount` | `20` | a batch of more deletes than this is a mass delete |
| `massDelete.percentMinFiles` | `5` | the percent rule applies to a batch of more files than this |
| `massDelete.percent` | `25` | a batch over this share of the live files is a mass delete, from 0 to 100 |

The default `allowlist` is `.obsidian/**` (which means the config folder) and `**/*.<extension>` for `md`, `canvas`, `base`, `json`, `yaml`, `yml`, `css`, `txt`, `png`, `jpg`, `jpeg`, `gif`, `bmp`, `svg`, `webp`, `avif`, `mp3`, `wav`, `m4a`, `ogg`, `3gp`, `flac`, `mp4`, `webm`, `ogv`, `mov`, `mkv` and `pdf`. A file that is not on the list stays on the disk and on the server, and gets no changes. `obsink-settings.json` always syncs. `.obsinkignore` of the CLI applies on top of the list.

One invalid key makes the whole file invalid. The device then keeps the last valid values, or the defaults when it read no valid file since start. Without a file, the defaults apply.

## Backup and recovery

- Delete cost: a note keeps its newest `OBSINK_SNAPSHOT_RETENTION` snapshots on the server, also after the file is deleted. A blob keeps its old versions for `OBSINK_BLOB_RETENTION_DAYS` days.
- Plugin: the command "Restore a deleted file" brings back a deleted file. The command "Restore file to an earlier version" restores a note snapshot or, for an attachment, an older blob.
- CLI: `obsink history <path>` lists the blob versions and note snapshots of a file. `obsink restore <path> --version <rev>` restores one of them. `obsink restore <path> --deleted` restores a deleted file. When several deleted files have the same path, it lists their IDs and stops.
- The CLI stops when it cannot read a folder of the vault. Only a file that is not there counts as deleted.
- The CLI deletes a file on disk at once and for good. There is no local trash. Recover it from the server with the commands above.
- Backup: `obsink-server backup <dest>` writes `<dest>/sync.db` and copies new blob files to `<dest>/blobs`. It is safe while the server runs. Run it again to update the backup.

## Limits

- Mobile cannot sync in the background. Sync runs while Obsidian is in the foreground. On resume the plugin reconnects and catches up from the log.
- YAML frontmatter comments and layout stay for keys that did not change. A changed key is rewritten. Spacing before an inline comment is normalised.
- Frontmatter with invalid YAML counts as body text until it is valid.
- A JSON, canvas or config file that does not parse is not synced until it is valid. The plugin shows one error in the activity log and the CLI writes one warning to the log for each time a file turns invalid.
- Frontmatter and JSON arrays (except root string arrays) are one value. Two devices that change the same array at once keep one of the two.
- Canvas node stacking order follows the order of the last file on each device. New nodes sort by ID.
- Updates to a note that has an open editor are not read from disk. The editor is the source. The disk copy follows when Obsidian saves.
- The server can see how many devices exist and the type of each file (note, canvas, data, blob, config).
- The shared audit log shows which device pushed, renamed, deleted or conflicted, for the last 7 days. The server sees the device, the time, the doc ID and the size of each row. Paths and messages are encrypted. Read it with the command "Show shared audit log" in the plugin, `obsink log` in the CLI, or `obsink-server audit` (plaintext columns only).
- Version history has the granularity of snapshots, not single keystrokes.
- The largest blob is 256 MiB.
- A note, canvas or data file above the large file limit (`largeFileLimitMiB`, default 10 MiB) syncs as a blob. A blob has no character merge. A change on both sides makes a conflict copy.

## Repository layout

- `plugin/`: the Obsidian plugin (TypeScript, Yjs, CodeMirror 6). It syncs a vault while Obsidian runs. Remote edits show in the open editor.
- `server/`: the relay server (Rust, one static binary). It stores encrypted updates, snapshots, and blobs, and sends each update to the other devices. It cannot read or merge content.
- `cli/`: the command-line client (Rust, one static binary). It syncs a folder without Obsidian, for example on a headless machine.
- `protocol/`: the shared message spec, the test vectors, and the shared Rust crate (`obsink-protocol`) that the server and the CLI use.
- `docker/`: Dockerfile and compose examples for the server and the CLI.

Architecture: `docs/architecture.md`. Threat model: `docs/security/threat-model.md`.
