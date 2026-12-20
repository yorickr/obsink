# Allowlist

The `allowlist` key of the [synced settings](configuration.md#synced-settings) lists the path patterns of the files that sync. A file that is not on the list stays on the disk only, and gets no changes. It is never sent to the server. `obsink-settings.json` always syncs. `.obsinkignore` of the CLI applies on top of the list.

## Default

- `.obsidian/**` (this means the config folder). Only some files in it sync. See [Config folder files](#config-folder-files).
- `**/*.<extension>` for these extensions: `md`, `canvas`, `base`, `json`, `yaml`, `yml`, `css`, `txt`, `png`, `jpg`, `jpeg`, `gif`, `bmp`, `svg`, `webp`, `avif`, `mp3`, `wav`, `m4a`, `ogg`, `3gp`, `flac`, `mp4`, `webm`, `ogv`, `mov`, `mkv`, `pdf`

## Config folder files

The allowlist lets a config folder path pass. The type rules then decide which files sync:

- `*.json` files in the config folder root, for example `app.json` and `appearance.json`.
- `*.json` and `*.css` files in `themes/`.
- `*.css` files in `snippets/`.
- `data.json` of each plugin.
- The files of a plugin, when [plugin sync](../concepts/plugin-sync.md) is on for that plugin.

`community-plugins.json` and the `cache` folder do not sync. Other config folder files do not sync.

## Pattern syntax

The exact syntax is in [PROTOCOL.md](../../protocol/PROTOCOL.md). In short:

- `/` separates segments. `**` matches zero or more segments. `*` matches any run of characters in one segment. `?` matches one character.
- A pattern must match the whole path. Matching ignores case.
- A wildcard does not match a name that starts with `.`. Hidden files and folders sync only when a pattern names them.
- The CLI does not walk or watch a hidden folder, except the config folder and the names that a pattern gives.
