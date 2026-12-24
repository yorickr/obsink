# Sync and merge

**Summary:** A device sends the changes that the server has not confirmed, and pulls the changes that it has not seen. Each file type has a merge rule. Local edits are never overwritten without a choice.

## Reconnect, live updates and compaction

- On reconnect, a device pulls the file index first. It then pushes all changes that the server did not confirm. Last, it pulls each doc from its cursor. The cursor is the last sequence number that the device has for the doc. Updates are safe to repeat.
- If the server sends an update older than the saved position of a doc (the server lost updates, for example after a restore from a backup), the device sends its whole doc to the server again. It keeps this state after a restart, until the server confirms it.
- The server sends each accepted update to all other connected devices.
- Compaction: a device uploads an encrypted snapshot. The server then deletes the updates that the snapshot covers. See [Server storage](server-storage.md).
- By default, a device makes a snapshot after 200 updates, or after 10 updates when the last snapshot is 10 minutes old.
- A send that fails is tried again at the next connection. `obsink sync --once` then ends with exit code 1.

```mermaid
sequenceDiagram
  participant A as device A
  participant S as server
  Note over A,S: reconnect
  A->>S: pull the file index
  S-->>A: index entries
  A->>S: push changes that the server did not confirm
  A->>S: pull each doc from its cursor
  S-->>A: missing snapshots and updates
```

## Pull and push of one doc

A pull sends the newest snapshot only when it is newer than the cursor. Then it sends each update after the snapshot. When no snapshot is sent, it sends each update after the cursor. The last message gives the newest sequence number of the doc.

A push stores the update on the server. The server sends it to the other connected devices. It then confirms the update to the sender with the sequence number.

```mermaid
sequenceDiagram
  participant A as device A
  participant S as server
  participant B as device B
  Note over A,S: pull one doc
  A->>S: pull, after the cursor
  opt cursor is before the newest snapshot
    S-->>A: newest snapshot
  end
  loop each update after the snapshot or the cursor
    S-->>A: update
  end
  S-->>A: synced, with the newest sequence number
  Note over A,S: push one change
  A->>S: push update
  S->>S: store update with the next sequence number
  S-->>B: update
  S-->>A: ack with the sequence number
```

## Sessions

About 60 seconds before a session ends, the device logs in again over HTTP and gets a new session. It then sends the new session on the open connection. The server answers with the new expiry. The connection stays open with no resync.

If the new session is not valid for the same device and login method, the server closes the connection. See [Login](login.md).

```mermaid
sequenceDiagram
  participant C as device
  participant S as server
  Note over C,S: connection open
  C->>S: HTTP log in (about 60 s before the end)
  S-->>C: new session and expiry
  C->>S: send new session on the open connection
  alt valid for this device and login method
    S-->>C: new expiry
  else not valid
    S-->>C: close the connection
  end
```

## File types and merge rules

| File | Merge rule |
|---|---|
| Note (`.md`) | Characters in the text. Keys in the frontmatter. |
| Canvas | Per node and per field. |
| `.base`, `.yaml`, `.yml`, `.json` | Per key. A root list of strings is a set. Other lists are one value. For different values on the same key, the last write wins. |
| Other files | One blob. The server keeps old blobs. A change on both sides keeps both versions. |

- A note, canvas or data file above the large file limit is a blob. The limit does not apply to config files.
- A file keeps its type until its next local edit. At that edit the device classifies the file again. The file keeps its ID and history.
- A disk edit of a JSON or YAML file changes only the keys that the edit changed since the file and the doc last agreed. A key that another device changed stays.
- A note whose frontmatter does not parse, and a JSON, YAML, canvas or config file that does not parse, is not synced until it is valid. The device shows one warning when the file turns invalid.
- The config folder is `.obsidian`, or the folder that you set in Obsidian. The CLI finds it from `obsink-settings.json`.
- Only some config folder files sync. See [Config folder files](../reference/allowlist.md#config-folder-files).
- `community-plugins.json` does not sync.

### Which files sync

1. An invalid path does not sync.
2. `obsink-settings.json` in the config folder always syncs.
3. A path that the [allowlist](../reference/allowlist.md) does not match does not sync.
4. The rules for the config folder, for plugins, and for the extension decide the type.

For a path that does not sync, a device changes nothing on the disk and sends nothing. When the CLI sees a changed allowlist, it pulls the whole index again.

## Protect local edits

- A remote delete does not remove a file with a local edit that is not synced. The file stays with its text, including edits that are not sent yet, and syncs again as a new file. A file without such an edit is removed. If the file cannot be removed, it stays as it is, and the delete is tried again on the next sync.
- A remote change of an attachment does not overwrite a local edit. A conflict copy keeps the local edit. See [Conflicts](conflicts.md).
- An attachment that is deleted on this device and changed on another device is deleted. Its versions stay on the server.
- A remote change of a config file does not overwrite an edit that you made on the disk after the device read the file. The device keeps the disk edit. When the two edits do not overlap, the device merges them.
- When Obsidian changes a note on the disk while a remote change arrives, the device merges by line. Edits to different lines both stay, also when the lines are next to each other. Where edits change the same line, it keeps the disk text.
- When a file changes again and again while the command-line client merges it, the client does not write it. It tries again shortly, and the file syncs when the edits stop.
- A remote delete, rename or move also removes the folders that are empty after it.
- The plugin stops the scan when it cannot read a folder in the config folder. No file is counted as deleted.

## Mass-delete guard

A batch of deletes is a mass delete when it is more than `fileCount` files, or more than `percentMinFiles` files and more than `percent` of the live files. See the [settings](../reference/configuration.md#synced-settings).

A remote delete counts only when it is newer than what the device knows of the file, and the device has written or read the file. A delete does not count when the file stays: it has an edit that is not synced, it has a rename that is not sent yet, or it is a plugin file on a device where plugin code sync or that plugin is off.

- Plugin: asks you. If you refuse, the status is "error: stopped: mass delete" and sync stops. Run Pause sync and then Resume sync, or restart Obsidian. If you confirm, a file that is back on disk while the question is open is kept and not deleted on the other devices.
- CLI: asks "Continue?" in a terminal. Else it exits with code 1. `--allow-mass-delete` skips the stop and logs a warning.
- Deletes that arrive while connected count together when less than half a second is between them.

Why the guard exists: see [decision 6](../adr/0006-mass-delete-needs-confirmation.md).

## Version history

- The server keeps the newest 20 snapshots of each doc.
- "Restore file to an earlier version" applies the chosen version as new edits. Other devices get it as a normal change. A line diff shows the change before you restore.
- A converted file has snapshots and blob versions under one ID. All of them show.

See [Restore a file](../how-to/restore-a-file.md).

## Activity log

The plugin keeps the last 500 sync events of the device in memory. It resets on restart. "Show sync activity" opens it. A note or attachment that fails to write or upload does not stop sync. It is tried again at the next connect. "Resolve sync conflicts" lists the failures.
