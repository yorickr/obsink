# FAQ

**Summary:** Short answers with links.

- **Can the server read my notes?** No. The server stores encrypted data. See [Threat model](threat-model.md).
- **I lost my passphrase. Can I get my data back?** No. The passphrase makes the key. It never goes to the server.
- **Two devices edit the same note. What happens?** The text merges without a conflict. See [Sync and merge](sync-and-merge.md).
- **When do I get a conflict copy?** When two files cannot merge: the same new path on two devices, or an attachment that changed on two devices. See [Conflicts](conflicts.md).
- **I renamed a file on one device. Does the other device keep the edits?** Yes. A rename changes the path of the file ID. See [Sync and merge](sync-and-merge.md).
- **Can I get back a deleted file?** Yes, for a limited time. See [Restore a file](../how-to/restore-a-file.md).
- **Does sync run in the background on a phone?** No. See [Limits](../reference/limits.md).
- **Which files sync?** The files on the [allowlist](../reference/allowlist.md).
- **Something is wrong. Where do I look?** See [Troubleshoot](../how-to/troubleshoot.md).
