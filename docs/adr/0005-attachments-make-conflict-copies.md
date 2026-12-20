# 5. An attachment that changed on two devices makes a conflict copy

## Status

Accepted.

## Context

Attachments are binary files. They cannot merge. A rule must decide what happens when two devices change the same attachment while apart. No rule may lose data.

## Decision

The local file becomes `name (conflict <device>).ext`. The remote file takes the original path. You choose: keep mine, keep theirs, or keep both. A local edit never uploads over a newer remote version.

## Considered options

- Last write wins. It lost because one edit would vanish with no sign of it.

## Consequences

- No data is lost. Both versions stay until you choose.
- You must resolve each conflict by hand.
- A text file above the large file limit syncs as a blob, so it follows the same rule. See [Limits](../reference/limits.md).
