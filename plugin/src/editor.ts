import * as Y from "yjs";
import { Annotation, Compartment, StateEffect, Transaction, type Extension, type ChangeSpec } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { yRemoteSelectionsTheme } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import { EDITOR, applyFile, noteFmBlock, splitNote } from "./models";
import { textChanges } from "./util";

export const bindingCompartment = new Compartment();
const fromRemote = Annotation.define<boolean>();
const redraw = Annotation.define<boolean>();

export interface NoteBindingHandle {
  destroy(): void;
}

class Caret extends WidgetType {
  constructor(private color: string, private name: string) {
    super();
  }
  eq(o: Caret): boolean {
    return o.color === this.color && o.name === this.name;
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

function remoteSelections(ytext: Y.Text, awareness: Awareness, fmLen: () => number): Extension {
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
      update(u: ViewUpdate) {
        const local = awareness.getLocalState();
        if (local) {
          const hasFocus = u.view.hasFocus;
          const sel = hasFocus ? u.state.selection.main : null;
          const off = fmLen();
          if (sel) {
            const anchor = Y.createRelativePositionFromTypeIndex(ytext, Math.max(0, sel.anchor - off));
            const head = Y.createRelativePositionFromTypeIndex(ytext, Math.max(0, sel.head - off));
            const cur = local.cursor;
            if (!cur || !Y.compareRelativePositions(Y.createRelativePositionFromJSON(cur.anchor), anchor) || !Y.compareRelativePositions(Y.createRelativePositionFromJSON(cur.head), head)) {
              awareness.setLocalStateField("cursor", { anchor, head });
            }
          } else if (local.cursor && hasFocus) {
            awareness.setLocalStateField("cursor", null);
          }
        }
        const decos: any[] = [];
        const off = fmLen();
        const len = u.state.doc.length;
        awareness.getStates().forEach((state: any, id: number) => {
          if (id === ydoc.clientID || !state.cursor?.anchor || !state.cursor?.head) return;
          const a = Y.createAbsolutePositionFromRelativePosition(state.cursor.anchor, ydoc);
          const h = Y.createAbsolutePositionFromRelativePosition(state.cursor.head, ydoc);
          if (!a || !h || a.type !== ytext || h.type !== ytext) return;
          const color = state.user?.color ?? "#30bced";
          const colorLight = state.user?.colorLight ?? color + "33";
          const name = state.user?.name ?? "Anonymous";
          const start = Math.min(len, Math.min(a.index, h.index) + off);
          const end = Math.min(len, Math.max(a.index, h.index) + off);
          if (start !== end) decos.push(Decoration.mark({ attributes: { style: `background-color: ${colorLight}` }, class: "cm-ySelection" }).range(start, end));
          decos.push(Decoration.widget({ widget: new Caret(color, name), side: h.index - a.index > 0 ? 1 : -1 }).range(Math.min(len, h.index + off)));
        });
        this.decorations = Decoration.set(decos, true);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

export const bindingHost: Extension = bindingCompartment.of([]);

export function createNoteBinding(view: EditorView, ydoc: Y.Doc, awareness: Awareness, onActivity: () => void, stillValid: () => boolean = () => true): NoteBindingHandle {
  const ytext = ydoc.getText("body");
  const fm = ydoc.getMap("fm");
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
    if (!valid()) return;
    const cur = view.state.doc.toString();
    const curBlock = cur.slice(0, splitNote(cur).fmLen);
    const target = noteFmBlock(ydoc, curBlock) + ytext.toString();
    if (target === cur) {
      fmLen = splitNote(cur).fmLen;
      return;
    }
    view.dispatch({ changes: textChanges(cur, target), annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)] });
    fmLen = splitNote(target).fmLen;
  };

  const bodyObserver = (e: Y.YTextEvent, tr: Y.Transaction) => {
    if (tr.origin === EDITOR || !valid()) return;
    const changes: ChangeSpec[] = [];
    let pos = fmLen;
    for (const d of e.delta) {
      if (d.retain !== undefined) pos += d.retain;
      else if (d.insert !== undefined) changes.push({ from: pos, to: pos, insert: d.insert as string });
      else if (d.delete !== undefined) {
        changes.push({ from: pos, to: pos + d.delete, insert: "" });
        pos += d.delete;
      }
    }
    if (pos > view.state.doc.length) return syncAllFromDoc();
    view.dispatch({ changes, annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)] });
  };

  const fmObserver = (_: Y.YEvent<any>[], tr: Y.Transaction) => {
    if (tr.origin === EDITOR || !valid()) return;
    const cur = view.state.doc.sliceString(0, fmLen);
    const block = noteFmBlock(ydoc, cur);
    if (block === cur) return;
    view.dispatch({ changes: textChanges(cur, block), annotations: [fromRemote.of(true), Transaction.addToHistory.of(false)] });
    fmLen = block.length;
  };

  const onLocal = (u: ViewUpdate) => {
    if (!u.docChanged || !valid()) return;
    for (const tr of u.transactions) {
      if (!tr.docChanged || tr.annotation(fromRemote)) continue;
      onActivity();
      let slow = false;
      tr.changes.iterChanges((fromA) => {
        if (fromA < fmLen || (fmLen === 0 && fromA < 4)) slow = true;
      });
      if (!slow && fmLen === 0 && tr.state.doc.sliceString(0, 3) === "---") slow = true;
      if (slow) {
        const text = tr.state.doc.toString();
        applyFile(ydoc, "md", text, EDITOR);
        fmLen = splitNote(text).fmLen;
        continue;
      }
      const off = fmLen;
      ydoc.transact(() => {
        let adj = 0;
        tr.changes.iterChanges((fromA, toA, _fb, _tb, ins) => {
          const text = ins.sliceString(0, ins.length, "\n");
          if (toA > fromA) ytext.delete(fromA - off + adj, toA - fromA);
          if (text.length) ytext.insert(fromA - off + adj, text);
          adj += text.length - (toA - fromA);
        });
      }, EDITOR);
    }
  };

  const ext: Extension = [yRemoteSelectionsTheme, remoteSelections(ytext, awareness, () => fmLen), EditorView.updateListener.of(onLocal)];
  const install = (e: Extension) => {
    try {
      view.dispatch({ effects: bindingCompartment.reconfigure(e) });
    } catch {
      view.dispatch({ effects: StateEffect.appendConfig.of(e) });
    }
  };
  handle = {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ytext.unobserve(bodyObserver);
      fm.unobserveDeep(fmObserver);
      try {
        install([]);
      } catch {}
    },
  };
  if (!stillValid()) {
    destroyed = true;
    return handle;
  }
  syncAllFromDoc();
  install(ext);
  ytext.observe(bodyObserver);
  fm.observeDeep(fmObserver);
  return handle;
}

export interface EditorAttacher {
  attachEditor(path: string, view: EditorView, user: { name: string; color: string }, stillValid: () => boolean): Promise<(() => void) | null>;
}

export function isNestedEditor(view: EditorView): boolean {
  return !!view.dom.parentElement?.closest(".cm-editor");
}

export function editorHost(engine: () => EditorAttacher | null, pathOf: (view: EditorView) => string | null, user: () => { name: string; color: string }): Extension {
  return ViewPlugin.fromClass(
    class {
      path: string | null = null;
      detach: (() => void) | null = null;
      attaching = false;
      token = 0;
      constructor(view: EditorView) {
        this.sync(view);
      }
      update(u: ViewUpdate) {
        this.sync(u.view);
      }
      sync(view: EditorView) {
        const e = engine();
        const path = pathOf(view);
        if (path === this.path && (this.detach || this.attaching || !e)) return;
        if (path === this.path && this.path === null) return;
        this.teardown();
        this.path = path;
        if (!e || !path || !path.endsWith(".md")) return;
        const t = ++this.token;
        const stillValid = () => t === this.token && pathOf(view) === path;
        this.attaching = true;
        void e
          .attachEditor(path, view, user(), stillValid)
          .then((d) => {
            if (t !== this.token) return d?.();
            this.attaching = false;
            this.detach = d;
          })
          .catch(() => {
            if (t === this.token) this.attaching = false;
          });
      }
      teardown() {
        this.token++;
        this.attaching = false;
        const d = this.detach;
        this.detach = null;
        d?.();
      }
      destroy() {
        this.teardown();
      }
    },
  );
}
