# Limits

- Mobile cannot sync in the background. Sync runs while Obsidian is in the foreground. On resume the plugin reconnects and catches up.
- YAML frontmatter comments and layout stay in the local file for keys that did not change. A comment does not reach other devices. A changed key is rewritten. Spacing before an inline comment is normalised.
- Frontmatter with invalid YAML counts as body text until it is valid.
- A JSON, canvas or config file that does not parse is not synced until it is valid. The plugin shows one error in the activity log. The CLI writes one warning each time a file turns invalid.
- Frontmatter and JSON lists (except root lists of strings) are one value. Two devices that change the same list at once keep one of the two.
- Canvas node stacking order follows the order of the last file on each device. New nodes sort by ID.
- Updates to a note with an open editor are not read from disk. The editor is the source. The disk copy follows when Obsidian saves.
- The server can see how many devices exist and the type of each file (note, canvas, data, blob, config).
- The shared audit log shows which device pushed, renamed, deleted or had a conflict. It keeps the last 7 days by default. `OBSINK_AUDIT_RETENTION_DAYS` sets the period. The server also keeps at most `OBSINK_AUDIT_MAX_ROWS` rows (default 100000), and the oldest rows go first, so the log can cover a shorter period. Paths and messages are encrypted. See [Audit log](../concepts/audit-log.md).
- Version history has the granularity of snapshots, not single keystrokes.
- The largest blob is 256 MiB.
- A note, canvas or data file above the large file limit (default 10 MiB) syncs as a blob. A blob has no character merge. A change on both sides makes a conflict copy.
