# 2. Merge text with a CRDT (Yjs)

## Status

Accepted.

## Context

Two devices can edit the same note at the same time, also while offline. Text must merge with no conflict files. The server cannot merge, because it cannot read the content.

## Decision

Each text file is a Yjs doc. Devices merge the changes. Each file type has its own data model: characters for note text, keys for frontmatter and data files, nodes for canvas files.

## Consequences

- Text has no conflict files.
- Updates are safe to send twice.
- Two devices that change the same array at the same time keep one of the two values.
- The update log grows until a device makes a snapshot.
