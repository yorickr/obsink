# Glossary

These words have one meaning in Obsink docs.

- **Device**: one install of the Obsink plugin, or one CLI folder. Each device has its own login. The server lists the devices of the vault.
- **Vault**: the set of synced files. One server holds one vault. A vault has one passphrase.
- **Doc**: the merged data of one text file (note, canvas, data file or config file). Many devices can change a doc at the same time. The doc merges the changes without conflicts.
- **Blob**: a file that is stored as one unit, for example an image or a PDF. A blob has no character merge. A change on two devices at the same time makes a conflict copy.
- **File ID**: the random number that names one file for all time. A rename changes the path of the file ID. The ID stays.
- **Pairing code**: a code that the server prints. You enter it on a new device one time. It works once and expires.
- **Passphrase**: the secret that you choose on the first device. It makes the key that encrypts all content. It never goes to the server. A lost passphrase cannot be recovered.
- **Relay**: the Obsink server. It stores encrypted data and sends each change to the other devices. It cannot read or merge the content.
- **Snapshot**: a saved state of one doc. A device makes snapshots so that the server can delete old small updates. You can restore a file to a snapshot.
- **Allowlist**: the list of path patterns that sync. A file that is not on the list stays on the disk and is not synced.
- **Base**: the text of a file that the disk and the doc last agreed on. A device uses it to merge an edit on the disk with a change from another device.
- **Unsent edit**: a local change that the relay does not have yet.
- **Conflict copy**: a second file that keeps your local data when a merge is not possible. Its name is `name (conflict <device>).ext`, with a number after the device name when that name is taken.
- **Audit log**: the shared list of events (which device pushed, renamed, deleted, or had a conflict). All devices can read it.
- **Login method**: how a device proves its identity. The two methods are device key (pairing code) and OIDC (login at an identity provider).
- **Epoch**: a random value that the server holds. A restore from a backup sets a new epoch. A device that sees a new epoch pulls the whole index again.
- **Mass delete**: a batch of deletes above the set file count or share of the live files. The device asks you before it applies it.
