# Back up and restore the server

## Back up

```
obsink-server backup <dest>
```

This writes `<dest>/sync.db` and copies new blob files to `<dest>/blobs`. It is safe while the server runs. Run it again to update the backup.

## Restore

1. Stop the server.
2. Run:
   ```
   obsink-server restore <backup-dir>
   ```
   The folder holds `sync.db` and `blobs/`.
3. Start the server.

Clients pull the whole index again, and send the local files that the restored index lacks. Always use `restore`. A database file that you copy back by hand does not make clients pull again.
