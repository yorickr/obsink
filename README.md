# Obsink

Live sync for Obsidian vaults. The server cannot read your vault. All content is encrypted on the device first.

```mermaid
flowchart LR
  A["Obsidian<br/>device A"] <-->|encrypted| S["relay server<br/>(sees only ciphertext)"]
  B["Obsidian or CLI<br/>device B"] <-->|encrypted| S
```

- A change shows on your other devices in about one second.
- Text merges at character level. There are no conflict files for text.
- A rename and a concurrent edit merge.
- The open note stays in the editor. The cursor does not jump. Remote cursors show.
- A sync never overwrites a local edit that is not synced.
- A CLI syncs a vault to a folder on a machine without Obsidian.

## Quick start

1. Start the server:
   ```
   mise run backend
   ```
   It prints a pairing code.
2. Install the plugin in your vault:
   ```
   mise run install <vault>
   ```
3. In Obsidian, enable "Obsink". In its settings, enter the server URL (`http://127.0.0.1:8787`), enter the pairing code, press "Pair with code", then enter a passphrase and press "Unlock and start sync".

Use https for a remote server. Mobile can block plain `http` and `ws`.

## Two doors

- **Run and use Obsink:** [Get started](docs/tutorials/getting-started.md), then the [how-to guides](docs/README.md#run-and-use-obsink) and the [configuration](docs/reference/configuration.md).
- **Contribute:** [CONTRIBUTING.md](CONTRIBUTING.md), the [docs index](docs/README.md) and the [glossary](GLOSSARY.md).
