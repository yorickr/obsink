# 1. The relay cannot read content

## Status

Accepted.

## Context

Users host the server on a machine that they may not fully control. The server stores notes, attachments and file names.

## Decision

A device encrypts all content before it sends it. The key comes from a passphrase that never goes to the server. The server stores and forwards only ciphertext. File paths are encrypted. The server sees a keyed hash of each path, only to keep paths unique.

## Consequences

- The server cannot merge updates. A device compacts the update log and uploads the snapshot.
- The server cannot search or index content.
- A lost passphrase cannot be recovered.
- A weak passphrase is a risk, because the server holds the data that an attacker needs to guess it offline.
