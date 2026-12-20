# Server storage

**Summary:** The server keeps encrypted updates, snapshots, a file index, a device list and blobs. It sees no file names. It deletes old data on a schedule.

## What the server stores

- A log of encrypted updates for each doc.
- Encrypted snapshots.
- A file index: file IDs, file types, deleted flags, and an encrypted record with the path.
- The devices of the vault, and their login methods.
- Blobs, as files on the disk.

A committed write survives a crash. The server writes a blob completely to the disk before it answers the upload.

## Snapshots and versions

- A snapshot covers the updates of a doc up to one sequence number. When the server stores a snapshot, it deletes the updates that the snapshot covers.
- The server keeps only the newest snapshots of each doc. The number is set with `OBSINK_SNAPSHOT_RETENTION`, which is 20 by default. See the [configuration](../reference/configuration.md).
- A device can list the snapshots of a doc. The list gives the sequence number, the time and the size of each one. It can then get one snapshot.

```mermaid
sequenceDiagram
  participant D as device
  participant S as server
  D->>S: snapshot of a doc up to a sequence number
  alt sequence number is not valid or beyond the log
    S-->>D: error
  else not newer than the newest snapshot
    S-->>D: ack, nothing stored
  else newer
    S->>S: store the snapshot
    S->>S: delete the updates up to that sequence number
    S->>S: keep only the newest snapshots
    S-->>D: ack
  end
  D->>S: list the snapshots of a doc
  S-->>D: list with sequence number, time and size
  D->>S: get the snapshot at a sequence number
  alt snapshot exists
    S-->>D: snapshot data
  else no such snapshot
    S-->>D: error
  end
```

## Paths

The server sees no paths. Each index entry has an encrypted record with the path, and a path key. The path key is a keyed hash of the path in a normal form (lowercase, Unicode NFC). The server keeps the path key unique among live files. This gives the same case-insensitive path rule on Windows, macOS and Linux. The server does not learn any name.

## Blob cleanup

- The server deletes a blob that no live file uses, after `OBSINK_BLOB_RETENTION_DAYS` days. It never deletes a blob younger than 1 hour.
- An old blob of a file stays as a version of the file for the same time. You can restore it.
- The server refuses an index entry for a blob that was not uploaded.

## Index epoch

The server has an epoch: a random value. A restore from a backup sets a new epoch. A device that sees a new epoch pulls the whole index again, and sends the local files that the restored index lacks. Use `obsink-server restore` for a restore. A database file that you copy back by hand does not change the epoch.

Why the epoch exists: see [decision 8](../adr/0008-index-epoch-resets-clients-after-restore.md).

See [Back up and restore the server](../how-to/back-up.md).

## Exact details

[Internals](../reference/internals.md).
