// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { EditorState, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { bindingHost, createNoteBinding, editorHost, isNestedEditor, type NoteBindingHandle } from "../src/editor";
import { applyFile, Format, REMOTE, renderFile } from "../src/models";

const views: EditorView[] = [];
const handles: NoteBindingHandle[] = [];

afterEach(() => {
  handles.splice(0).forEach((h) => h.destroy());
  views.splice(0).forEach((v) => v.destroy());
});

function open(doc: Y.Doc, text: string): EditorView {
  applyFile(doc, Format.Markdown, text);
  const view = new EditorView({
    state: EditorState.create({ doc: text, extensions: [bindingHost] }),
    parent: document.body,
  });
  views.push(view);
  handles.push(createNoteBinding(view, doc, new Awareness(doc), () => {}));
  return view;
}

function link(a: Y.Doc, b: Y.Doc): void {
  a.on("update", (u: Uint8Array, o: unknown) => o !== REMOTE && Y.applyUpdate(b, u, REMOTE));
  b.on("update", (u: Uint8Array, o: unknown) => o !== REMOTE && Y.applyUpdate(a, u, REMOTE));
}

function pair(text: string) {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const view = open(a, text);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
  link(a, b);
  return { a, b, view };
}

describe("note editor binding", () => {
  it("does not write another note's text into the doc when the view switches files", () => {
    const doc = new Y.Doc();
    let valid = true;
    applyFile(doc, Format.Markdown, "note A");
    const view = new EditorView({
      state: EditorState.create({ doc: "note A", extensions: [bindingHost] }),
      parent: document.body,
    });
    views.push(view);
    handles.push(
      createNoteBinding(
        view,
        doc,
        new Awareness(doc),
        () => {},
        () => valid,
      ),
    );
    valid = false;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "note B, different" } });
    expect(doc.getText("body").toString()).toBe("note A");
  });

  it("applies a remote body edit without moving the cursor off its text", () => {
    const { b, view } = pair("hello world");
    view.dispatch({ selection: EditorSelection.cursor(11) });
    b.getText("body").insert(0, "XX");
    expect(view.state.doc.toString()).toBe("XXhello world");
    expect(view.state.selection.main.head).toBe(13);
  });

  it("keeps a cursor before a remote edit where it was", () => {
    const { b, view } = pair("hello world");
    view.dispatch({ selection: EditorSelection.cursor(5) });
    b.getText("body").insert(11, "!!");
    expect(view.state.doc.toString()).toBe("hello world!!");
    expect(view.state.selection.main.head).toBe(5);
  });

  it("maps local typing in the body to the body text after frontmatter", () => {
    const text = "---\ntitle: A\n---\nbody";
    const { a, b, view } = pair(text);
    view.dispatch({ changes: { from: text.length, insert: "!" } });
    expect(a.getText("body").toString()).toBe("body!");
    expect(b.getText("body").toString()).toBe("body!");
    expect(a.getMap("fm").get("title")).toBe("A");
  });

  it("shows a remote frontmatter change by touching only that region", () => {
    const text = "---\ntitle: A\nstatus: x\n---\nbody";
    const { b, view } = pair(text);
    view.dispatch({ selection: EditorSelection.cursor(text.length) });
    b.getMap("fm").set("title", "Z");
    expect(view.state.doc.toString()).toBe("---\ntitle: Z\nstatus: x\n---\nbody");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("writes a local frontmatter edit to the map", () => {
    const text = "---\ntitle: A\nstatus: x\n---\nbody";
    const { a, b, view } = pair(text);
    view.dispatch({ changes: { from: text.indexOf("A"), to: text.indexOf("A") + 1, insert: "B" } });
    expect(a.getMap("fm").get("title")).toBe("B");
    expect(b.getMap("fm").get("title")).toBe("B");
    expect(b.getText("body").toString()).toBe("body");
  });

  it("merges a local body edit with a remote property edit", () => {
    const text = "---\ntitle: A\n---\nbody";
    const { a, b, view } = pair(text);
    b.getMap("fm").set("title", "Q");
    view.dispatch({ changes: { from: view.state.doc.length, insert: " more" } });
    expect(view.state.doc.toString()).toBe("---\ntitle: Q\n---\nbody more");
    expect(renderFile(a, Format.Markdown, null)).toBe(renderFile(b, Format.Markdown, null));
  });

  it("creates frontmatter when the user types a new block", () => {
    const { a, view } = pair("body");
    view.dispatch({ changes: { from: 0, insert: "---\nk: v\n---\n" } });
    expect(a.getMap("fm").get("k")).toBe("v");
    expect(a.getText("body").toString()).toBe("body");
  });

  it("publishes the cursor at the end of a line after a local edit", () => {
    const doc = new Y.Doc();
    const text = "- blablabla\nnext";
    applyFile(doc, Format.Markdown, text);
    const awareness = new Awareness(doc);
    const view = new EditorView({
      state: EditorState.create({ doc: text, selection: EditorSelection.cursor(11), extensions: [bindingHost] }),
      parent: document.body,
    });
    views.push(view);
    handles.push(createNoteBinding(view, doc, awareness, () => {}));
    Object.defineProperty(view, "hasFocus", { value: true });
    view.dispatch({ changes: { from: 11, insert: "x" }, selection: { anchor: 12 } });
    const head = awareness.getLocalState()!.cursor.head;
    expect(Y.createAbsolutePositionFromRelativePosition(head, doc)?.index).toBe(12);
  });

  it("stops observing after destroy", () => {
    const { b, view } = pair("abc");
    handles[0].destroy();
    b.getText("body").insert(0, "Z");
    expect(view.state.doc.toString()).toBe("abc");
  });

  it("converges two editors typing at once", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const va = open(a, "one two");
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
    const vb = open(b, "one two");
    link(a, b);
    va.dispatch({ changes: { from: 0, insert: "A" } });
    vb.dispatch({ changes: { from: vb.state.doc.length, insert: "B" } });
    expect(va.state.doc.toString()).toBe("Aone twoB");
    expect(vb.state.doc.toString()).toBe("Aone twoB");
  });
});

describe("editor host", () => {
  it("attaches once and keeps the binding while the user types", async () => {
    const doc = new Y.Doc();
    applyFile(doc, Format.Markdown, "hello\n");
    let attaches = 0;
    const engine = {
      async attachEditor(_path: string, view: EditorView, _user: unknown, stillValid: () => boolean) {
        attaches++;
        await new Promise((r) => setTimeout(r, 1));
        if (!stillValid()) return null;
        const h = createNoteBinding(view, doc, new Awareness(doc), () => {}, stillValid);
        return () => h.destroy();
      },
    };
    const host = editorHost(
      () => engine,
      () => "note.md",
      () => ({ name: "a", color: "#000" }),
    );
    const view = new EditorView({
      state: EditorState.create({ doc: "hello\n", extensions: [bindingHost, host] }),
      parent: document.body,
    });
    views.push(view);
    await new Promise((r) => setTimeout(r, 100));
    view.dispatch({ changes: { from: 6, insert: "world\n" } });
    await new Promise((r) => setTimeout(r, 100));
    expect(attaches).toBe(1);
    expect(doc.getText("body").toString()).toBe("hello\nworld\n");
  });

  it("attaches only to the main editor, not to nested editors such as table cells", async () => {
    const attached: number[] = [];
    const engine = {
      async attachEditor(_path: string, view: EditorView) {
        attached.push(view.state.doc.length);
        return () => {};
      },
    };
    const host = editorHost(
      () => engine,
      (v) => (isNestedEditor(v) ? null : "note.md"),
      () => ({ name: "a", color: "#000" }),
    );
    const main = new EditorView({
      state: EditorState.create({ doc: "| a | b |\n", extensions: [host] }),
      parent: document.body,
    });
    views.push(main);
    const cell = new EditorView({ state: EditorState.create({ doc: "a", extensions: [host] }), parent: main.dom });
    views.push(cell);
    await new Promise((r) => setTimeout(r, 50));
    expect(attached).toEqual([10]);
  });
});
