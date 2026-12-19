# Overview

**Summary:** Devices keep your files. The server stores only encrypted data and sends each change to the other devices.

## Parts

- **Plugin**: runs in Obsidian. It syncs the vault while Obsidian runs. Remote edits show in the open editor.
- **CLI**: syncs a folder on a machine without Obsidian.
- **Server (relay)**: one static binary. It stores encrypted updates, snapshots and blobs.
- **Protocol**: the message format between devices and server. See [PROTOCOL.md](../../protocol/PROTOCOL.md).

```mermaid
flowchart LR
  subgraph A["device A"]
    VA["vault"] <--> EA["sync engine<br/>one doc per file<br/>local state"]
  end
  subgraph S["relay server"]
    LOG[("update log")]
    SNAP["snapshots"]
    IDX["file index<br/>(IDs, types)"]
    BLOB["blobs"]
  end
  subgraph B["device B"]
    VB["vault"] <--> EB["sync engine<br/>one doc per file<br/>local state"]
  end
  EA <-->|"encrypted, live connection"| S
  EA <-->|"blob upload and download"| S
  EB <-->|"encrypted, live connection"| S
  EB <-->|"blob upload and download"| S
```

## Rules of the design

- A device encrypts all content before it leaves the device. See [decision 1](../adr/0001-relay-cannot-read-content.md).
- The server cannot merge. Devices merge, and devices compact the update log.
- A file has a file ID. A rename changes the path of the ID. See [decision 3](../adr/0003-file-id-for-renames.md).
- Each file type has its own merge rule. See [Sync and merge](sync-and-merge.md).
- Every device downloads every file on the [allowlist](../reference/allowlist.md).

## Next

- [Server storage](server-storage.md)
- [Sync and merge](sync-and-merge.md)
- [Client state](client-state.md)
