# Editor binding

**Summary:** The binding keeps the open editor and the doc of a note equal in both directions. A remote edit reaches the open editor as a small change. The cursor and the undo history stay.

## Terms

- Doc: the shared data of one file. It merges changes from many devices.
- Editor: CodeMirror 6, the editor in Obsidian. Its document is a plain string.
- Binding: the part that keeps the editor and the doc equal.

## Why a binding is needed

Without a binding, a remote edit reaches the doc only. The open editor shows it after the file is written to disk and Obsidian reloads it. The reload resets the cursor and the undo history. With a binding, the editor gets the remote edit at once and keeps both.

## Layout of a note doc

| Part | Content |
|---|---|
| body | the note text after the frontmatter |
| frontmatter | the keys and values |
| key order | the order of the frontmatter keys |

The editor text is the frontmatter block followed by the body. The binding tracks the length of the frontmatter block, to map a position in the editor to a position in the body.

## Attach and detach

1. The binding attaches to each main note editor. A nested editor, such as a table cell in Live Preview, gets none.
2. Only notes (`.md`) get a binding. Canvases, data files and blobs do not.
3. If the path of the editor changes, the old binding detaches and a new one attaches. A binding checks before each action that the editor still shows the same file, and destroys itself if not.
4. When Obsidian destroys an editor, the binding detaches and never attaches to that editor again.
5. A new binding for a file destroys the old one first.

While a note is bound, Obsidian writes the editor text to disk, and the doc has that text already. A reconcile of a bound note only stores the disk hash. So the stored hash always names a disk text that the doc contains, also after a restart.

On detach, the engine clears the cursor state and schedules a reconcile. If the disk hash equals the stored hash, the doc is written to disk. Otherwise the disk text is applied to the doc. That text came from the doc, so the diff is empty, or it reverts only remote edits that arrived after the save.

With the editor closed, no binding is active. The engine unloads the doc after 30 seconds idle, unless work is pending.

## Two directions

### Editor to doc (local edit)

- A change after the frontmatter maps to deletes and inserts in the body, in one transaction.
- A change that touches the frontmatter, or can start a frontmatter block, parses the whole note. It compares the frontmatter and the body with the doc and applies the difference.

### Doc to editor (remote edit)

- A change in the body becomes editor changes, shifted by the frontmatter length.
- A change in the frontmatter replaces the old block with the smallest change.
- As a fallback, the binding renders the full note and applies the difference. It does so on attach, and when a change does not fit the editor text.
- A remote change is not in the local undo stack. Undo reverts only your own edits.

## Loop prevention

Two marks stop an edit from going back to where it came from. Doc changes from the editor carry an editor mark. Editor changes from the doc carry a remote mark. Each side ignores changes with its own mark.

## Remote cursors

- Each device sends its cursor, name and color as encrypted messages. The server only forwards them.
- A cursor is a relative position. It follows its character when other users edit the text.
- The editor draws remote selections and carets from these messages.
