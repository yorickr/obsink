# Internals

Exact details for contributors. For the concepts, see the [overview](../concepts/overview.md). For the messages, see [PROTOCOL.md](../../protocol/PROTOCOL.md).

## Server database

- SQLite in WAL mode with `synchronous=FULL`.
- Tables: the per-doc update log (`doc_id`, `seq`, update bytes, time), snapshots, the file index (`files`), `docseq` (the per-doc sequence counter), `devices` (with a `revoked` column), `pairing` (the hash and expiry of each pairing code), `blobs` (`hash`, `size`, `created`, `unref_since`), `blob_history` (`file`, `rev`, `blob`, `meta`, `created`), `audit` (`id`, `time`, `device`, `kind`, `doc`, `seq`, `size`, `payload`) and `vault`, a key/value table (`k`, `v`) with the rows `salt`, `kdf`, `key_check` and `epoch`.
- A blob upload writes a temp file, syncs it, renames it, and syncs the blob folder before the answer.
- A blob check answers `200` only when the file length equals the recorded size. An upload writes the file again when the length differs.
- Blob cleanup and blob upload take the same lock. Cleanup removes the file first, then the `blobs` row. A row in `blob_history` goes away with its blob.
- An index update with a new blob adds a row to `blob_history`. A blob version list returns `rev`, `blob`, `meta`, `created` and `size`, newest first. It also works for a deleted file.
- An index update with a blob that has no `blobs` row gets the error `blob not uploaded`. An index update that references a blob clears its unreferenced time.

## Epoch, backup and restore

1. The `vault` row `epoch` holds 16 random hex characters. The server creates it when it is missing, and sends it when the connection is ready.
2. `obsink-server backup <dest>` runs `VACUUM INTO` a temp file, flushes, renames it to `<dest>/sync.db`, and copies the blob files that `<dest>/blobs` lacks. It is safe while the server runs.
3. `obsink-server restore <backup-dir>` copies `sync.db` and the blob files into `OBSINK_DATA` and sets a new epoch. It refuses when a server holds the lock file `server.lock`, or when the database cannot be opened.
4. A client stores the last epoch. A different epoch resets the saved index revision to 0, so the client pulls the whole index again. The reset marks each local tombstone as an unsent index entry, so a live server entry does not bring the file back.
5. After the pull, each live file with revision 0 is queued like a new file. A doc is sent in full. A blob is uploaded. The queue comes from stored state, so a client that stops after the reset finishes the queue at the next connect.

The saved index revision moves only past changes that the device applied: not past a failed entry, not past a live entry before the index pull of the connection is applied, and, for an own confirmed change, only when it reached the revision before it.

## Client state

- Plugin: browser database (IndexedDB). Each vault folder has its own database, so two folders with the same vault ID do not share records. On desktop the database name has the vault ID and the first 16 hex characters of the SHA-256 hash of the folder path. On mobile the folder path is not known, and the name has the vault ID only. The note databases use the same name part. The first start after the upgrade copies the old databases of the vault ID to the new names, writes a migration marker as the last write, and then deletes the old databases. A start after a crash repeats the copy, or only deletes the old databases when the marker exists. A second folder with the same vault ID finds no old databases and starts empty. A folder that is moved or renamed has a new name and starts empty. It holds the doc state, the cursor, the state vector that the server confirmed, dirty docs, pending index entries, blob state, snapshot state, last hash, stat, conflicts, failures, and the base text of each note.
- CLI: one SQLite database in WAL mode for each folder. Tables: `files` (ID, path, type, content hash, mtime, size, deleted), `docs` (Yjs state, `seq` cursor, acknowledged state vector), `meta` (index revision, schema version, device values, base texts), `pending` (operations that the server did not acknowledge), `dirs` (folders that the CLI made), `conflicts` and `old_copies`.
- The plugin writes the cursor of a doc to its store only after the doc state write is complete. The in-memory cursor moves at once. The stored value always covers state that is on disk.
- In the plugin, the update of one keystroke confirms the doc only when the edits before it are confirmed.
- A broken doc keeps its cursor, so the next pull gets the failed update again. The mark is in memory only.
- When the server sends an update below the cursor of a doc, the plugin stores an empty acknowledged state vector and the dirty flag before it pushes the doc. The next connection pushes the doc again if the push failed.
- The CLI writes a downloaded file, then syncs it to disk.

## Sync

- A device pushes the doc state since the last confirmed state vector. The server confirmation marks only the content of the confirmed message as sent.
- A doc pull runs for 24 docs at the same time by default (`OBSINK_PULL_BATCH`).
- Each reconnect starts a new connection epoch. A resync stops when its epoch is old.
- Resync order: index pull, apply entries, queue unknown files, send pending index entries, upload pending blobs, scan the vault, push dirty docs, pull all docs, download missing blobs one at a time.
- A failed blob download is tried again after 5 s, 30 s, 2 min, then every 5 min. The first failure adds an error event. The retry stops when the file is deleted, the blob hash changes or the engine stops.
- A remote rename or delete also removes empty folders. The plugin keeps the config folder, and keeps a folder that holds a hidden entry where it can see one (desktop).

## Allowlist change in the CLI

The CLI stores the allowlist of its last full index pull. When it differs, the CLI pulls the whole index again and writes the pulled docs to disk. After a failure it tries again after a delay or at the next connection. A file that was edited while excluded replaces the remote text.

## Old copy check

A deleted record matches by path key. The last-seen time is the time when this device last saw the record, with the time of enrollment as fallback. In the CLI it is the stored mtime when above 0, else the enrollment time. When the time is unknown, the user decides. A record whose blob cleanup removed the blob cannot be compared, so the file uploads as a new file. For blobs, only live records with the same file name are checked for a move. Notes and canvases are compared on the rendered doc. Blobs are compared by the SHA-256 of the plaintext. The CLI deletes the file. The plugin moves it to the trash.

After "keep", the path is on a list so that the next sync uploads it without a question.

## Local write protection

- Before a client writes a doc to disk, it checks that the text on disk did not change since the read. When it did, the client merges the text now on disk with the doc text, with the text it read as the base: a JSON or YAML file by key, other files by line. Where both changed the same key or line, the disk value stays. It applies the result to the doc and writes it. When the result is not valid, the file is reconciled again later. The plugin does the same when the file changed again. The command-line client merges again up to three times when the file keeps changing, then waits and tries later.
- A bound note: Obsidian writes the editor text to disk, and the doc has it already. A reconcile then only stores the disk hash and stat.

## Mass-delete wait

Both clients hold a live delete and the index entries after it until half a second passes without one.

## Plugin sync details

- A device uploads the files of a plugin when the toggle is on. It downloads and writes them when the toggle is on and the plugin runs here.
- Obsink writes `community-plugins.json` with a tag, so that this write does not change the shared list.
- The server version of a manifest is kept per blob hash.
- Deleting a plugin removes the override and calls the Obsidian internal uninstall to remove the folder.

## Merge details for data files

A key is written only when its value differs from the stored value (deep equality, key order ignored). Two devices that write the same value cause no change.

A disk edit of a JSON or YAML file is applied as the difference from the last text that the file and the doc agreed on. That text is stored for these files, as for notes. Where the doc has no stored text, the disk text is applied as a whole.
