# Get started

You start a server, pair the plugin, and see a first sync. It takes about 10 minutes.

You need: [mise](https://mise.jdx.dev), Docker, Obsidian, and a vault.

## 1. Start the server

```
mise run backend
```

The server prints a pairing code on start. For another code, run `mise run backend:pair`. The server listens on `http://127.0.0.1:8787`.

## 2. Install the plugin

```
mise run install <vault>
```

In Obsidian, enable "Obsink" in the community plugins list.

## 3. Pair and unlock

1. Open the Obsink settings.
2. Enter the server URL `http://127.0.0.1:8787`.
3. Enter the pairing code and press "Pair with code".
4. Enter a passphrase and press "Unlock and start sync".

The first device sets the passphrase. Use the same passphrase on every other device. A lost passphrase cannot be recovered.

## 4. See a first sync

1. Add a second device. See [Add a device](../how-to/add-a-device.md). The CLI is the fastest: [Use the CLI](../how-to/use-the-cli.md).
2. Edit a note on one device.
3. The change shows on the other device in about one second.

The status bar shows: connected, syncing, syncing N files, N unsynced, synced HH:MM, N files failed, paused, offline, or error.

## Next

- [Configuration](../reference/configuration.md)
- [Back up the server](../how-to/back-up.md)
- [Sync and merge](../concepts/sync-and-merge.md)
