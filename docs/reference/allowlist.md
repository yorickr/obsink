# Allowlist

The `allowlist` key of the [synced settings](configuration.md#synced-settings) lists the path patterns of the files that sync. A file that is not on the list stays on the disk and on the server, and gets no changes. `obsink-settings.json` always syncs. `.obsinkignore` of the CLI applies on top of the list.

## Default

- `.obsidian/**` (this means the config folder)
- `**/*.<extension>` for these extensions: `md`, `canvas`, `base`, `json`, `yaml`, `yml`, `css`, `txt`, `png`, `jpg`, `jpeg`, `gif`, `bmp`, `svg`, `webp`, `avif`, `mp3`, `wav`, `m4a`, `ogg`, `3gp`, `flac`, `mp4`, `webm`, `ogv`, `mov`, `mkv`, `pdf`

## Pattern syntax

The exact syntax is in [PROTOCOL.md](../../protocol/PROTOCOL.md). In short:

- `/` separates segments. `**` matches zero or more segments. `*` matches any run of characters in one segment. `?` matches one character.
- A pattern must match the whole path. Matching ignores case.
- A wildcard does not match a name that starts with `.`. Hidden files and folders sync only when a pattern names them.
- The CLI does not walk or watch a hidden folder, except the config folder and the names that a pattern gives.
