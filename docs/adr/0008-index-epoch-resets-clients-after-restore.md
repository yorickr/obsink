# 8. A new index epoch resets clients after a restore

## Status

Accepted.

## Context

A restore from a backup moves the server back in time. A client that keeps its saved index position would not notice. The client and the restored server would disagree, and a live server entry could bring back a file that the client deleted.

## Decision

The server holds an epoch, a random value. A restore sets a new epoch. A client that sees a new epoch resets its saved index position and pulls the whole index again. The client marks each local delete as an unsent index entry, and it sends the local files that the restored index lacks.

## Considered options

- Clients trust the saved position. It lost because a restored server and its clients would disagree with no sign of it.

## Consequences

- You must use `obsink-server restore`. A database file that you copy back by hand does not change the epoch.
- After a restore, each client pulls the whole index once.
