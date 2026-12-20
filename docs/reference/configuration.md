# Configuration

## Server

All server settings are environment variables.

| Name | Default | Meaning |
|---|---|---|
| `OBSINK_BIND` | `127.0.0.1:8787` | listen address |
| `OBSINK_DATA` | `./data` | holds `sync.db` and `blobs/` |
| `OBSINK_BLOB_RETENTION_DAYS` | `30` | time after which garbage collection deletes a blob that no file uses. The time counts from when the blob became unreferenced, not from the upload. A blob uploaded less than 1 hour ago is never deleted |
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

The server refuses to start when OIDC is on and `OBSINK_OIDC_ALLOWED_SUBS` is empty, or when both login methods are off.

## Client

Settings for each device. A value below 1, or one that is not a whole number, gives the default.

| CLI variable | Plugin setting | Default | Meaning |
|---|---|---|---|
| `OBSINK_COMPACT_AFTER` | Compaction threshold | `200` | updates of a note before the device makes a snapshot |
| `OBSINK_PULL_BATCH` | Pull batch | `24` | notes that the device pulls at the same time |

## Synced settings

Synced settings apply to all devices. They are in `obsink-settings.json` in the config folder (`.obsidian`, or the folder that you set in Obsidian). Change them in the "Synced settings" section of the plugin settings. The CLI only reads the file.

| Key | Default | Meaning |
|---|---|---|
| `largeFileLimitMiB` | `10` | large file limit in MiB, from 1 to 255 |
| `allowlist` | see [Allowlist](allowlist.md) | path patterns of the files that sync |
| `massDelete.fileCount` | `20` | a batch of more deletes than this is a mass delete |
| `massDelete.percentMinFiles` | `5` | the percent rule applies to a batch of more files than this |
| `massDelete.percent` | `25` | a batch over this share of the live files is a mass delete, from 0 to 100 |

One invalid key makes the whole file invalid. The device then keeps the last valid values, or the defaults when it read no valid file since start. Without a file, the defaults apply.

## Plugin controls

- Pause sync: stops sync on this device. It stays stopped after a restart.
- Resume sync: starts sync again.
- Reset sync state ("Danger zone"): deletes the local sync state and uploads the whole vault again. It keeps the pairing and the passphrase.
- Download vault from server ("Danger zone"): moves the synced files to the system trash, deletes the local sync state and downloads the vault. It keeps the pairing and the passphrase.
- Forget this device ("Danger zone"): stops sync and deletes the pairing and the passphrase from this device.

## Status bar

connected, syncing, syncing N files, N unsynced, synced HH:MM, N files failed, paused, offline, error, or error: authentication failed. "error: log in again" means the IdP refused the refresh token. Press the login button in the settings. "error: authentication failed" means the server refused the login. The device does not retry by itself. "error: stopped: mass delete" means that you refused a mass delete.

For a note or attachment that fails, press "Try again" in "Resolve sync conflicts". For a name that Obsidian refuses, press "Rename". It renames the file on all devices.
