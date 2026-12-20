# Send a document

**Summary:** A device turns a file change into an encrypted update and sends it. The server stores it and tells the other devices. Attachments use blob upload.

A note is the example. Canvas, data and config files use the same flow with another data model.

## From the vault to the engine

```mermaid
flowchart TD
    A[file create or change] --> B{a write that Obsink made, same hash?}
    B -- yes --> Z[ignore]
    B -- no --> C[wait 150 ms]
    C --> E{on the allowlist?}
    E -- no --> Z
    E -- yes --> F{known file?}
    F -- no --> G[create a new file]
    F -- yes --> H[compare disk with the doc]
    O[open note in the editor] --> P[editor binding changes the doc]
```

- If the note is open in the editor, the disk compare does nothing. The editor binding changes the doc directly.

## New note

The device makes a random file ID and a path key, and makes the doc from the text. It then sends an index entry with the path key and the encrypted path record. The index diagram below shows the server side.

The server sees no path. It sees only the path key and the encrypted record.

## Index sync

On connect, the device asks for the index entries after its last revision. When the device creates a file, it sends the new entry to the server.

```mermaid
sequenceDiagram
    participant E as device
    participant S as server
    participant O as other devices
    E->>S: ask for the entries after the last revision
    S-->>E: entries and the new revision
    E->>S: send the index entry
    alt path key used by another live file
        S-->>E: reject path_conflict
        E->>E: same content: adopt the other file. Different: conflict copy
    else ok
        S->>S: store the entry
        S-->>O: the index entry
        S-->>E: ack with the revision
        E->>E: push the doc
    end
```

## Push

```mermaid
sequenceDiagram
    participant E as device
    participant S as server
    participant O as other devices
    E->>E: encrypt the update (XChaCha20-Poly1305)
    E->>S: push {doc, data}
    S->>S: next sequence number, store
    S-->>O: update {doc, seq, data}
    S-->>E: ack {seq}
    E->>E: mark as confirmed, maybe make a snapshot
```

A device pushes only when it is connected and the index entry is confirmed.

## Offline

The update stays in the local state. At the next connect, the device sends one push for each doc with unconfirmed changes. A repeated push is safe.

## Attachments

```mermaid
sequenceDiagram
    participant E as device
    participant S as server
    E->>E: encrypt the file, hash the ciphertext
    E->>S: HEAD /blob/{hash}
    alt 404: the server does not have the blob
        E->>S: PUT /blob/{hash} with the bytes
        alt body over 256 MiB
            S-->>E: 413
        else bad hash, or SHA-256 of the body differs from the hash
            S-->>E: 400
        else stored
            S-->>E: 204
        end
    end
    E->>S: send the index entry with the blob hash
```

The HEAD request returns 200 only when the server has the blob with the same length. Otherwise it returns 404.

A failed upload is sent again at the next resync.

Receive:

1. The device gets an index entry with a blob hash.
2. It downloads the blob with GET /blob/{hash}, checks the hash, and decrypts it. The server returns 404 when it does not have the blob.
3. It writes the file to the disk.

To list the earlier versions of an attachment, the device asks the server for the blob versions of the file. The server returns the list, newest first.

- A device downloads each blob of a path that it syncs. It skips other paths. It downloads plugin files only for plugins that run on it.
- A file that is not on disk and has no blob state is downloaded. A file that is not on disk but has blob state was deleted on this device. The device marks the entry deleted and does not download it.
- A file in a plugin folder is written with all changed files of the plugin, with `manifest.json` last. See [Plugin sync](plugin-sync.md).
