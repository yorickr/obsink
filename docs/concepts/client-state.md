# Client state

**Summary:** Each device keeps its own state: one doc per file, a cursor per doc, and a list of what the server did not confirm yet.

- The plugin keeps its state in the browser database of Obsidian, one database for each vault folder. A vault folder that you move or rename starts with an empty state and pulls the whole vault again.
- The CLI keeps its state in one database for each synced folder.
- A device keeps for each doc: the doc state, the position in the server log (cursor), and what the server confirmed (acknowledged state).
- A device keeps for each file: the ID, the path, the type, the last content hash and the sync status.
- A device keeps the text on which the file and the doc last agreed. A merge of a disk edit with a remote change uses this text.
- A failed send waits and is tried again at the next connection.

The cursor moves only after the doc state is safe on the disk. After a crash the device pulls again from the saved cursor.

A doc is broken when an update fails to decrypt or to apply. The device shows an error. It never makes a snapshot of a broken doc. It tries the update again after a restart.

Exact tables: [Internals](../reference/internals.md).
