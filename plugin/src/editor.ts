import * as YDoc from "yjs";
import { Annotation, Compartment, StateEffect, Transaction, type Extension, type ChangeSpec } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { yRemoteSelectionsTheme } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import { EDITOR, Format, applyFile, noteFmBlock, splitNote } from "./models";
import { textChanges } from "./util";

export const bindingCompartment = new Compartment();
const fromRemote = Annotation.define<boolean>();
const redraw = Annotation.define<boolean>();

export interface NoteBindingHandle {
  destroy(): void;
}

class Caret extends WidgetType {
  constructor(
    private color: string,
    private name: string,
  ) {
    super();
  }
  // eslint-disable-next-line id-length
  eq(caret: Caret): boolean {
    return caret.color === this.color && caret.name === this.name;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");

    span.className = "cm-ySelectionCaret";
    span.style.backgroundColor = this.color;
    span.style.borderColor = this.color;
    span.appendChild(document.createTextNode("⁠"));
    const dot = document.createElement("div");

    dot.className = "cm-ySelectionCaretDot";
    span.appendChild(dot);
    span.appendChild(document.createTextNode("⁠"));
    const info = document.createElement("div");

    info.className = "cm-ySelectionInfo";
    info.textContent = this.name;
    span.appendChild(info);
    span.appendChild(document.createTextNode("⁠"));

    return span;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

function publishCursor(awareness: Awareness, ytext: YDoc.Text, update: ViewUpdate, off: number): void {
  const local = awareness.getLocalState();

  if (!local) return;

  const hasFocus = update.view.hasFocus;

  if (!hasFocus) return;

  const sel = update.state.selection.main;
  const anchor = YDoc.createRelativePositionFromTypeIndex(ytext, Math.max(0, sel.anchor - off));
  const head = YDoc.createRelativePositionFromTypeIndex(ytext, Math.max(0, sel.head - off));
  const cur = local.cursor;
  const same =
    cur &&
    YDoc.compareRelativePositions(YDoc.createRelativePositionFromJSON(cur.anchor), anchor) &&
    YDoc.compareRelativePositions(YDoc.createRelativePositionFromJSON(cur.head), head);

  if (!same) awareness.setLocalStateField("cursor", { anchor, head });
}

function cursorStyle(user: any): { color: string; colorLight: string; name: string } {
  const color = user?.color ?? "#30bced";

  return { color, colorLight: user?.colorLight ?? color + "33", name: user?.name ?? "Anonymous" };
}

function decorateCursor(awarenessState: any, ydoc: YDoc.Doc, ytext: YDoc.Text, len: number, off: number): any[] {
  const anchorPosition = YDoc.createAbsolutePositionFromRelativePosition(awarenessState.cursor.anchor, ydoc);
  const headPosition = YDoc.createAbsolutePositionFromRelativePosition(awarenessState.cursor.head, ydoc);

  if (!anchorPosition || !headPosition || anchorPosition.type !== ytext || headPosition.type !== ytext) return [];

  const { color, colorLight, name } = cursorStyle(awarenessState.user);
  const start = Math.min(len, Math.min(anchorPosition.index, headPosition.index) + off);
  const end = Math.min(len, Math.max(anchorPosition.index, headPosition.index) + off);
  const out: any[] = [];

  if (start !== end)
    out.push(
      Decoration.mark({ attributes: { style: `background-color: ${colorLight}` }, class: "cm-ySelection" }).range(
        start,
        end,
      ),
    );

  out.push(
    Decoration.widget({
      widget: new Caret(color, name),
      side: headPosition.index - anchorPosition.index > 0 ? 1 : -1,
    }).range(Math.min(len, headPosition.index + off)),
  );

  return out;
}

function remoteDecorations(awareness: Awareness, ydoc: YDoc.Doc, ytext: YDoc.Text, len: number, off: number): any[] {
  const decos: any[] = [];

  awareness.getStates().forEach((clientState: any, id: number) => {
    if (id === ydoc.clientID || !clientState.cursor?.anchor || !clientState.cursor?.head) return;

    decos.push(...decorateCursor(clientState, ydoc, ytext, len, off));
  });

  return decos;
}

function remoteSelections(ytext: YDoc.Text, awareness: Awareness, fmLen: () => number): Extension {
  const ydoc = ytext.doc!;

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      private listener: (c: { added: number[]; updated: number[]; removed: number[] }) => void;
      constructor(private view: EditorView) {
        this.listener = ({ added, updated, removed }) => {
          if (added.concat(updated, removed).some((id) => id !== ydoc.clientID)) {
            queueMicrotask(() => view.dispatch({ annotations: [redraw.of(true)] }));
          }
        };

        awareness.on("change", this.listener);
      }
      destroy() {
        awareness.off("change", this.listener);
      }
      update(update: ViewUpdate) {
        this.decorations = Decoration.set(
          remoteDecorations(awareness, ydoc, ytext, update.state.doc.length, fmLen()),
          true,
        );
      }
    },
    { decorations: (pluginValue) => pluginValue.decorations },
  );
}

export const bindingHost: Extension = bindingCompartment.of([]);

function deltaToChanges(delta: YDoc.YTextEvent["delta"], fmLen: number): { changes: ChangeSpec[]; pos: number } {
  const changes: ChangeSpec[] = [];
  let pos = fmLen;

  for (const dir of delta) {
    if (dir.retain !== undefined) pos += dir.retain;
    else if (dir.insert !== undefined) changes.push({ from: pos, to: pos, insert: dir.insert as string });
    else if (dir.delete !== undefined) {
      changes.push({ from: pos, to: pos + dir.delete, insert: "" });
      pos += dir.delete;
    }
  }

  return { changes, pos };
}

function touchesFrontMatter(transaction: Transaction, fmLen: number): boolean {
  let slow = false;

  transaction.changes.iterChanges((fromA) => {
    if (fromA < fmLen || (fmLen === 0 && fromA < 4)) slow = true;
  });

  return slow || (fmLen === 0 && transaction.state.doc.sliceString(0, 3) === "---");
}

/** Writes one local editor transaction into the doc. Returns the new front matter length. */
function mirrorLocal(transaction: Transaction, ydoc: YDoc.Doc, ytext: YDoc.Text, fmLen: number): number {
  if (touchesFrontMatter(transaction, fmLen)) {
    const doc = transaction.state.doc.toString();

    applyFile(ydoc, Format.Markdown, doc, EDITOR);

    return splitNote(doc).fmLen;
  }

  ydoc.transact(() => {
    let adj = 0;

    transaction.changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
      const insertedText = ins.sliceString(0, ins.length, "\n");

      if (toA > fromA) ytext.delete(fromA - fmLen + adj, toA - fromA);

      if (insertedText.length) ytext.insert(fromA - fmLen + adj, insertedText);

      adj += insertedText.length - (toA - fromA);
    });
  }, EDITOR);

  return fmLen;
}

function installExtension(view: EditorView, extension: Extension): void {
  try {
    view.dispatch({ effects: bindingCompartment.reconfigure(extension) });
  } catch {
    view.dispatch({ effects: StateEffect.appendConfig.of(extension) });
  }
}

function replaceFrontMatter(view: EditorView, ydoc: YDoc.Doc, fmLen: number): number {
  const cur = view.state.doc.sliceString(0, fmLen);
  const block = noteFmBlock(ydoc, cur);

  if (block === cur) return fmLen;

  view.dispatch({
    changes: textChanges(cur, block),
    annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)],
  });

  return block.length;
}

function replaceFromDoc(view: EditorView, ydoc: YDoc.Doc, ytext: YDoc.Text): number {
  const cur = view.state.doc.toString();
  const curBlock = cur.slice(0, splitNote(cur).fmLen);
  const target = noteFmBlock(ydoc, curBlock) + ytext.toString();

  if (target === cur) return splitNote(cur).fmLen;

  view.dispatch({
    changes: textChanges(cur, target),
    annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)],
  });

  return splitNote(target).fmLen;
}

/** Writes the local edits of an editor update to the doc. */
function mirrorUpdate(
  update: ViewUpdate,
  ydoc: YDoc.Doc,
  ytext: YDoc.Text,
  fmLen: number,
  onActivity: () => void,
): number {
  for (const transaction of update.transactions) {
    if (!transaction.docChanged || transaction.annotation(fromRemote)) continue;

    onActivity();
    fmLen = mirrorLocal(transaction, ydoc, ytext, fmLen);
  }

  return fmLen;
}

/** Mirrors the local edits, then publishes the cursor on the edited Y.Text. Returns the new front matter length. */
function mirrorAndPublish(
  update: ViewUpdate,
  ydoc: YDoc.Doc,
  ytext: YDoc.Text,
  awareness: Awareness,
  fmLen: number,
  onActivity: () => void,
): number {
  const next = mirrorUpdate(update, ydoc, ytext, fmLen, onActivity);

  publishCursor(awareness, ytext, update, next);

  return next;
}

export function createNoteBinding(
  view: EditorView,
  ydoc: YDoc.Doc,
  awareness: Awareness,
  onActivity: () => void,
  stillValid: () => boolean = () => true,
): NoteBindingHandle {
  const ytext = ydoc.getText("body");
  const frontMatter = ydoc.getMap("fm");
  let fmLen = 0;
  let destroyed = false;
  let handle: NoteBindingHandle;

  const valid = (): boolean => {
    if (destroyed) return false;

    if (stillValid()) return true;

    handle.destroy();

    return false;
  };

  const syncAllFromDoc = () => {
    if (valid()) fmLen = replaceFromDoc(view, ydoc, ytext);
  };

  const bodyObserver = (textEvent: YDoc.YTextEvent, transaction: YDoc.Transaction) => {
    if (transaction.origin === EDITOR || !valid()) return;

    const { changes, pos } = deltaToChanges(textEvent.delta, fmLen);

    if (pos > view.state.doc.length) return syncAllFromDoc();

    view.dispatch({ changes, annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)] });
  };

  const fmObserver = (_: YDoc.YEvent<any>[], transaction: YDoc.Transaction) => {
    if (transaction.origin === EDITOR || !valid()) return;

    fmLen = replaceFrontMatter(view, ydoc, fmLen);
  };

  const onLocal = (update: ViewUpdate) => {
    if (valid()) fmLen = mirrorAndPublish(update, ydoc, ytext, awareness, fmLen, onActivity);
  };

  const ext: Extension = [
    yRemoteSelectionsTheme,
    remoteSelections(ytext, awareness, () => fmLen),
    EditorView.updateListener.of(onLocal),
  ];

  handle = {
    destroy() {
      if (destroyed) return;

      destroyed = true;
      ytext.unobserve(bodyObserver);
      frontMatter.unobserveDeep(fmObserver);

      try {
        installExtension(view, []);
      } catch {}
    },
  };

  if (!stillValid()) {
    destroyed = true;

    return handle;
  }

  syncAllFromDoc();
  installExtension(view, ext);
  ytext.observe(bodyObserver);
  frontMatter.observeDeep(fmObserver);

  return handle;
}

export interface EditorAttacher {
  attachEditor(
    path: string,
    view: EditorView,
    user: { name: string; color: string },
    stillValid: () => boolean,
  ): Promise<(() => void) | null>;
}

export function isNestedEditor(view: EditorView): boolean {
  return !!view.dom.parentElement?.closest(".cm-editor");
}

export function editorHost(
  engine: () => EditorAttacher | null,
  pathOf: (view: EditorView) => string | null,
  user: () => { name: string; color: string },
): Extension {
  return ViewPlugin.fromClass(
    class {
      path: string | null = null;
      detach: (() => void) | null = null;
      attaching = false;
      closed = false;
      token = 0;
      constructor(view: EditorView) {
        this.sync(view);
      }
      update(url: ViewUpdate) {
        if (!this.closed) this.sync(url.view);
      }
      sync(view: EditorView) {
        const editorAttacher = engine();
        const path = pathOf(view);

        if (path === this.path && (this.detach || this.attaching || !editorAttacher)) return;

        if (path === this.path && this.path === null) return;

        this.teardown();
        this.path = path;

        if (!editorAttacher || !path || !path.endsWith(".md")) return;

        const token = ++this.token;
        const stillValid = () => token === this.token && pathOf(view) === path;

        this.attaching = true;
        void editorAttacher
          .attachEditor(path, view, user(), stillValid)
          .then((data) => {
            if (token !== this.token) return data?.();

            this.attaching = false;
            this.detach = data;
          })
          .catch(() => {
            if (token === this.token) this.attaching = false;
          });
      }
      teardown() {
        this.token++;
        this.attaching = false;
        const detach = this.detach;

        this.detach = null;
        detach?.();
      }
      destroy() {
        this.closed = true;
        this.teardown();
      }
    },
  );
}
