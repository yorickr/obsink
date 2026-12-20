# Use the CLI

The CLI syncs a folder on a machine without Obsidian. It uses the same server and the same vault as the plugin.

## Pair, unlock and sync

```
mise run cli pair --server http://127.0.0.1:8787 --code <pairing code>
mise run cli unlock
mise run cli sync ./vault
```

With OIDC, use `mise run cli login --server <url>` in place of `pair`. If the identity provider supports the device grant, `login` prints a URL and a code. Open the URL in a browser where you are logged in, and approve the code. Otherwise `login` opens a browser and waits for the login to finish on a local callback.

Use the same passphrase as on your other devices. Edit a note in Obsidian and the file changes on disk in about one second. Edit the file on disk and the note changes in Obsidian.

## Notes

- `obsink sync ./vault --once` syncs one time and ends. It ends with exit code 1 when a send failed.
- A `.obsinkignore` file in the folder applies on top of the [allowlist](../reference/allowlist.md).
- The CLI deletes a file on disk at once and for good. There is no local trash. Restore it from the server: [Restore a file](restore-a-file.md).
- The CLI stops when it cannot read a folder of the vault. Only a file that is not there counts as deleted.
- Other commands: `obsink log`, `obsink status`, `obsink conflicts`, `obsink history`, `obsink restore`.
