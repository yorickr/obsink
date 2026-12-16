# Editor binding: CM6 and Y.Doc

## Terms

- Y.Doc: the Yjs document. It holds the shared data of one file. It merges changes from many devices without conflicts. Each file has one Y.Doc.
- Y.Text: a Yjs type for text. Each insert and delete is a CRDT operation.
- Y.Map: a Yjs type for key-value data.
- CM6: CodeMirror 6. It is the editor in Obsidian. Its document is a plain string. Its changes are `ChangeSpec` ranges.
- Binding: code that keeps the CM6 document and the Y.Doc the same, in both directions.

## Why a binding is needed

- The engine syncs the Y.Doc with the server and with disk. The user types in the CM6 editor.
- Without a binding, a remote edit reaches the Y.Doc only. The open editor does not show it until the file is written to disk and Obsidian reloads it. That reload resets the cursor and the undo history.
- With a binding, a remote edit is applied to the open editor as a small CM6 change. The cursor and the undo history stay.

## Y.Doc layout of a note

| Key | Type | Content |
|---|---|---|
| `body` | Y.Text | the note text after the frontmatter |
| `fm` | Y.Map | the frontmatter keys and values |
| `fmOrder` | Y.Array | the order of the frontmatter keys |

The CM6 document is the frontmatter block followed by `body`. The binding keeps `fmLen`, the length of the frontmatter block in the CM6 document. A position in CM6 is a position in `body` plus `fmLen`.

## Files

- `plugin/src/editor.ts`: `editorHost`, `createNoteBinding`, `remoteSelections`.
- `plugin/src/engine.ts`: `attachEditor` makes the awareness object and calls `createNoteBinding`.
- `plugin/src/models.ts`: `splitNote`, `noteFmBlock`, `applyFile`, `renderFile`.
- `plugin/src/util.ts`: `textChanges` makes a minimal CM6 change from an old string to a new string.
- `plugin/test/editor.test.ts`: tests of the binding in jsdom.

## Attach and detach

`editorHost` is a CM6 `ViewPlugin`. `main.ts` registers it in every Obsidian editor.

1. On each update it reads the file path of the view. `main.ts` gives no path for a nested editor (`isNestedEditor` in `editor.ts`), such as a table cell in Live Preview, so only the main note editor gets a binding.
2. If the path ends in `.md`, it calls `engine.attachEditor(path, view, user, stillValid)`.
3. If the path changes, it detaches the old binding and attaches a new one. A `token` counter drops the result of an `attachEditor` call that is no longer current.
4. When Obsidian destroys the view, `editorHost` detaches the binding and never attaches again to that view. Without this, the detach itself triggers an update that attaches a new binding to the dead view.
5. `stillValid` is true while the view still shows the same path. The binding checks it before each action and destroys itself if it is false.

`attachEditor` runs under the per-file lock. It loads the Y.Doc, runs `reconcileInner` so that disk and Y.Doc agree, and then calls `createNoteBinding`. It also creates one `Awareness` object for the Y.Doc.

While a note is bound, Obsidian writes the editor text to disk, and the binding has already put that text in the Y.Doc. A reconcile of a bound note (`editorSaved` in `engine.ts`) therefore only stores the disk hash as `lastHash` and the disk stat. It does not apply the disk text to the Y.Doc. So `lastHash` always names a disk text that the Y.Doc contains, also after a restart.

On detach, the engine clears the awareness state and schedules a reconcile. If the disk hash equals `lastHash`, the reconcile writes the Y.Doc to disk. If Obsidian saved the editor after the last reconcile, the disk text is applied to the Y.Doc. That text came from the Y.Doc, so the diff is empty, or it reverts only the remote edits that arrived after that save.

## Two directions

### CM6 to Y.Doc (local edit)

An `EditorView.updateListener` (`onLocal`) handles each CM6 transaction that changed the document.

- It skips transactions with the `fromRemote` annotation. These came from the Y.Doc.
- Fast path: the change is after the frontmatter block. The listener maps each CM6 range to a `ytext.delete` and `ytext.insert`. The position is `fromA - fmLen + adj`. `adj` is the length change of the earlier ranges in the same transaction. All operations are in one `ydoc.transact` with the origin `EDITOR`.
- Slow path: the change touches the frontmatter, or the note can start a frontmatter block. The listener calls `applyFile(ydoc, "md", text, EDITOR)`. This parses the whole note, diffs the frontmatter into `fm`, and diffs the body into `body`. Then it sets `fmLen` again.

### Y.Doc to CM6 (remote edit)

- `bodyObserver` watches `body`. It turns the Y.Text delta (`retain`, `insert`, `delete`) into CM6 changes and shifts each position by `fmLen`.
- `fmObserver` watches `fm` and `fmOrder` with `observeDeep`. It builds the new frontmatter block with `noteFmBlock` and replaces the old block with the smallest change.
- `syncAllFromDoc` is the fallback. It renders the full note from the Y.Doc and applies the difference to CM6. The binding calls it when it attaches, and when a delta does not fit the CM6 document.
- Each dispatch has `fromRemote` and `Transaction.addToHistory.of(false)`. The remote change is not in the local undo stack. Undo only reverts the user's own edits.

## Loop prevention

Two marks stop an edit from going back to where it came from:

- Y.Doc transactions from the editor have the origin `EDITOR`. Both observers return early for this origin.
- CM6 transactions from the Y.Doc have the `fromRemote` annotation. `onLocal` skips them.

## Remote cursors

- `awareness` (from `y-protocols`) holds the cursor and the user name and color of each device. The engine sends awareness updates as encrypted `awareness` messages on the WebSocket. The server only forwards them.
- `onLocal` (the update listener of the binding) writes the local selection to awareness as two Yjs relative positions (`anchor`, `head`) on each update. It runs after the edit is mirrored to the Y.Text. A relative position follows its character when other users edit the text.
- `remoteSelections` is a CM6 `ViewPlugin`. It draws the remote selections and carets.
- It reads the states of the other clients, converts their relative positions to absolute positions, adds `fmLen`, and draws a selection mark and a caret widget.
- Awareness changes from other clients trigger a redraw through an annotation.
- The theme `yRemoteSelectionsTheme` comes from `y-codemirror.next`. The binding does not use the rest of that package.

## Cases to know

- Editor closed: no binding is active. Sync and disk writes work as usual. The engine unloads the Y.Doc after 30 s idle, unless it has work pending.
- A binding for a file is unique. A new `attachEditor` for the same file destroys the old binding first.
- Only notes (`.md`) get a binding. Canvases, data files, and blobs do not.
