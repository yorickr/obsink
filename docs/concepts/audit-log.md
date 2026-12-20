# Audit log

**Summary:** One log for all devices, kept on the server. It shows what happened and which device did it.

- The server sets the device and the time on each row. Devices can only add rows.
- Server events have no payload: pushes, snapshots, index updates, path conflicts, connects, disconnects, logins (successful, failed, repeated), oversize frames, pairings, blob uploads and revocations.
- Device events have an encrypted payload that the server cannot read. It holds the path, the doc, the other file of a conflict, a message and the app version. The events are conflicts, renames, deletes, restores, compactions, errors and resyncs. Only local renames and deletes are logged. A remote change is already in the push row of the device that made it.
- A device queues a limited number of events and sends them when the connection is open. A failed send does not block sync. When the queue is full, the oldest event is dropped.
- Each push adds a row to the shared log. Pull events stay in the activity log of the device.
- The server deletes rows older than `OBSINK_AUDIT_RETENTION_DAYS` (default 7) and all but the newest `OBSINK_AUDIT_MAX_ROWS` (default 100000).

## Read the log

- Plugin: command "Show shared audit log".
- CLI: `obsink log [--since <dur>] [--device <name or id>] [--kind <kind>]`.
- Server: `obsink-server audit [--since <dur>]`. It shows only the plain columns. The payload shows as `<encrypted>`.
