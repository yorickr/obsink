CREATE TABLE devices_new(id TEXT PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL, pubkey TEXT, created INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
-- `revoked` is the column of `devices` if it exists, else the 0 of the outer query.
INSERT INTO devices_new SELECT id, name, method, pubkey, created, (SELECT revoked FROM devices WHERE devices.id = old.id) FROM (SELECT *, 0 AS revoked FROM devices) AS old;
DROP TABLE devices;
ALTER TABLE devices_new RENAME TO devices;
