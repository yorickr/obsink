# Restore a file

The server keeps the newest `OBSINK_SNAPSHOT_RETENTION` snapshots of a note, also after you delete the file. It keeps old blobs for `OBSINK_BLOB_RETENTION_DAYS` days.

## Plugin

- Deleted file: run the command "Restore a deleted file". Choose the file. If a live file holds the path, the restored file gets a "(conflict <device>)" name.
- Earlier version: run the command "Restore file to an earlier version". Choose a snapshot (note) or an older blob (attachment). For a note, a line diff shows the change before you restore. The list for an attachment has no diff.

## CLI

```
obsink history <path>
obsink restore <path> --version <rev>
obsink restore <path> --deleted
```

- `history` lists the blob versions and note snapshots of a file.
- `--version` restores one of them.
- `--deleted` restores a deleted file. Run it from inside the synced folder, or give a path inside it. When several deleted files have the same path, the command lists their IDs and stops.
