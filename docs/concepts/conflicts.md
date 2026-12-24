# Conflicts

**Summary:** Text merges without conflicts. A conflict copy is made only when two files cannot merge. These are the cases:

- A note or canvas with different content gets the same new path on two devices.
- An attachment changed on two devices.
- A locally edited file changes between document and attachment.
- Two names differ only in case.
- A disk copy differs from a synced file, and the device does not know the synced hash.

## Same path, two files

Two devices create the same path while apart. The files have different file IDs, so the merge does not apply. The device that finds the clash decides:

- Note or canvas with the same content: the device adopts the other file. No copy.
- Note or canvas, and the other file has no content yet: the device keeps its file and waits. After 30 seconds without content, the files count as different.
- Note or canvas with different content: both files stay. The local file becomes `name (conflict <device>).md`. The clash is a pending conflict.
- Data and config files: the device merges the keys of the other file into its own. For the same key the local value wins. No copy is made. For `obsink-plugins.json`, the IDs of both lists stay.
- Blobs: when this device never uploaded its file, the other file replaces it. Else both stay, with no pending conflict.
- Same file ID: the merge applies. No conflict.

A device that has a file at a synced path but never synced it (for example a new device) keeps the server content. When the content differs, the local file becomes a conflict copy.

## Attachments

- An attachment that changed on this device and on another device while apart, to different content: the local file becomes `name (conflict <device>).ext`, and the remote file takes the original path. The dialog shows the device, time and size of the local copy. The remote device is not shown. A version that this device could not upload counts as a change, also when the file goes back to its old content.
- The same new content on both sides makes no copy. A device makes the copy only after it has the remote content, so the local file stays in place while the download fails.
- An attachment that was renamed here and changed there combines: new name and new content, with no copy.
- A local edit while a newer remote version waits does not upload over the remote version.

Why a conflict copy: see [decision 5](../adr/0005-attachments-make-conflict-copies.md).

## Resolve a conflict

In the dialog, "mine" is the conflict copy. "Theirs" is the file at the original path.

- Keep mine, note or canvas: the file at the original path is deleted, and the copy is renamed to the original path.
- Keep mine, attachment, in Obsidian: the bytes of the copy replace the file at the original path. That file keeps its file ID. The copy is deleted. The CLI deletes the file at the original path and renames the copy.
- Keep theirs: the copy is deleted.
- Keep both: both files stay and the entry ends.

Only the device that found the clash holds the conflict. It ends when you resolve it, or when either file is deleted. Sync of other files continues.

- Plugin: a notice with a "Resolve" button. Also the command "Resolve sync conflicts", with a line diff.
- CLI: `obsink conflicts list [folder]`, `obsink conflicts diff <path>`, `obsink conflicts keep-mine|keep-theirs|keep-both <path>`. `<path>` is the copy or the original.

## Rename and move

- A rename onto a taken path gets the same conflict name.
- When the conflict name is taken, the name gets a number: `name (conflict <device> 2).ext`. A file on disk that does not sync also takes a name.
- A remote rename onto a path where this device has another file does this:
  - The same content: the renamed file takes its place. No copy.
  - The relay has that other file, with no unsent rename: it moves to a free name on this device only, until its own change arrives.
  - Data and config files: the keys of both files stay. For the same key the value of the file on this device wins.
  - Else the file on this device becomes a conflict copy.
- For this rename check, a file that is not UTF-8 text, that starts with a byte order mark, or that has a number of 16 digits or more, is compared only by its bytes. It does not merge.
- A file that you rename while the plugin is off keeps its ID. The device matches the new file to the old record by content.

## Possible old copies

A local file with no record at its path can be an old copy of a file that another device deleted. The device checks it before it uploads.

| Local file and matching record | Result |
|---|---|
| Content differs | Upload as a new file. |
| Content equal, the file moved on the server | Remove locally. The live file downloads at its new path. |
| Content equal, record deleted, file newer than the last time this device saw the record | Upload as a new file. |
| Content equal, record deleted, file older or time unknown | You decide: "Remove local copy" or "Keep and sync as new file". Until then the file stays and does not upload. |

- Plugin: a notice with a "Decide" button, and the command "Decide on possible old copies".
- CLI: in a terminal it asks. Without a terminal the file stays and is not uploaded, and `obsink status` lists it.
- An empty file is never an old copy.
