# Troubleshoot

Find the status bar text or the problem. Do the fix.

## Status bar

- **Sync: offline**: the device has no connection to the server. The plugin connects again by itself. Check the server URL in the settings and the network.
- **Sync: paused**: you paused sync. Run the command "Resume sync".
- **Sync: N files failed**: a file could not be sent or received. Open the tooltip of the status bar to read the last error. Run the command "Show sync activity" for the list of events. A failed blob download is tried again by itself. See [Internals](../reference/internals.md).
- **Sync: N unsynced**: files wait for the server. They go out when the connection is open.
- **Sync: error: log in again**: the identity provider refused the refresh token. Press the login button in the settings. See [Login](../concepts/login.md).
- **Sync: error: authentication failed**: the server did not accept this device. The device may be revoked. Pair the device again. See [Add a device](add-a-device.md).
- **Sync: error: stopped: mass delete**: you refused a batch of deletes. Sync stopped. Run "Pause sync" and then "Resume sync", or restart Obsidian. See [Sync and merge](../concepts/sync-and-merge.md#mass-delete-guard).

## Pairing and login

- The pairing code is not accepted: a code works once and expires. Make a new code on the server. See [Add a device](add-a-device.md).
- The passphrase is not accepted: the passphrase is the one from the first device. A lost passphrase cannot be recovered.
- OIDC login fails: see [Set up OIDC login](set-up-oidc.md).

## Files

- A file does not sync: check the [allowlist](../reference/allowlist.md).
- A file above the large file limit syncs as a blob and has no character merge. See [Limits](../reference/limits.md).
- A note whose frontmatter does not parse, and a JSON, canvas or config file that does not parse, is not synced until it is valid.
- A file named `name (conflict <device>).ext` is a conflict copy. See [Conflicts](../concepts/conflicts.md).
- A file was deleted by mistake: see [Restore a file](restore-a-file.md).

## Start again

- "Reset sync state" (settings): deletes the local sync state and uploads the whole vault again. Use it after the server data was deleted. It keeps the pairing and the passphrase.
- "Download vault from server" (settings): moves the synced files to the system trash and downloads the whole vault from the server.
- "Forget this device" (settings): deletes the pairing and the passphrase from this device.
