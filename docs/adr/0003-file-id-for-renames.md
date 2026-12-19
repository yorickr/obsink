# 3. A file ID names a file, not its path

## Status

Accepted.

## Context

A rename that is a delete plus a create loses history. It also cannot merge with an edit on another device.

## Decision

A device gives each new file a random file ID. A rename changes the path of the file ID. History and merge follow the ID.

## Consequences

- A rename and a concurrent edit merge.
- Two devices that create the same path at the same time make two file IDs. The device that finds the clash decides: it adopts the other file or keeps both as a conflict copy.
- A file that is renamed while the plugin is off is found again by its content.
