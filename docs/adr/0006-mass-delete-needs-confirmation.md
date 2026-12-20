# 6. A mass delete stops until you confirm

## Status

Accepted.

## Context

A delete on one device reaches all devices. One mistake, such as a wrong folder or a wrong sync of an empty folder, can remove many files everywhere. The server cannot read content, so it cannot judge a delete.

## Decision

A device checks each batch of deletes before it applies it. A batch is a mass delete when it is above a file count, or above a share of the live files. The plugin asks you. When you refuse, sync stops until you pause and resume, or restart Obsidian. The thresholds are settings. See [Configuration](../reference/configuration.md).

## Considered options

- Sync every delete, and restore from version history. It lost because the restore comes after the loss and costs work on every device.

## Consequences

- A real large delete needs one confirmation.
- The guard runs on the device, not on the server.
