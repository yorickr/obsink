// @vitest-environment node
// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { bindingHost, editorHost } from "../src/editor";
import { useCluster, type Cluster } from "./support/cluster";
import { indexed, settle, waitFor, type TestClient } from "./support/client";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of ["window", "document", "navigator", "Window", "HTMLElement", "Node", "Text", "Element", "getSelection", "MutationObserver", "getComputedStyle", "DOMParser"] as const) {
  if (!(k in g)) g[k] = (dom.window as unknown as Record<string, unknown>)[k];
}

const path = "Notes/a.md";
const user = { name: "dev", color: "#000" };

function newView(c: TestClient, doc: string = c.fs.text(path) ?? ""): EditorView {
  return new EditorView({ state: EditorState.create({ doc, extensions: [bindingHost] }), parent: document.body });
}

function hostedView(c: TestClient, doc: string): EditorView {
  const host = editorHost(
    () => c.engine,
    () => path,
    () => user,
  );
  return new EditorView({ state: EditorState.create({ doc, extensions: [bindingHost, host] }), parent: document.body });
}

function attach(c: TestClient, view: EditorView): Promise<(() => void) | null> {
  return c.engine.attachEditor(path, view, user, () => true);
}

function typeAt(view: EditorView, text: string): void {
  view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
}

async function indexedNote(c: TestClient, text: string): Promise<void> {
  c.fs.userWrite(path, text);
  await waitFor(() => indexed(c, path), "note indexed");
}

describe("typing next to a remote edit on a linked note", () => {
  const cl: Cluster = useCluster();

  it.each([
    ["A types first", 0, false],
    ["A types first", 100, false],
    ["A types first", 200, false],
    ["B types first", 0, false],
    ["B types first", 100, false],
    ["B types first", 200, false],
    ["A types first, A re-attaches between", 0, true],
    ["A types first, A re-attaches between", 100, true],
    ["A types first, A re-attaches between", 200, true],
    ["B types first, A re-attaches between", 0, true],
    ["B types first, A re-attaches between", 100, true],
    ["B types first, A re-attaches between", 200, true],
  ])("keeps both edits (%s, gap %i ms)", async (order, gap, reattach) => {
    const [a, b] = await cl.pairOf();
    await indexedNote(a, "hello\n");
    await waitFor(() => indexed(b, path) && b.fs.text(path) === "hello\n", "note on B");

    const va = newView(a);
    const vb = newView(b);
    let detachA = await attach(a, va);
    const detachB = await attach(b, vb);
    await settle(50);

    const first = order.startsWith("A") ? () => typeAt(va, "TYPED\n") : () => typeAt(vb, "REMOTE\n");
    const second = order.startsWith("A") ? () => typeAt(vb, "REMOTE\n") : () => typeAt(va, "TYPED\n");
    first();
    await settle(gap);
    second();
    if (reattach) {
      detachA?.();
      detachA = await attach(a, va);
    }
    await settle(800);
    for (const v of [va, vb]) {
      expect(v.state.doc.toString()).toContain("TYPED");
      expect(v.state.doc.toString()).toContain("REMOTE");
    }
    detachA?.();
    detachB?.();
    va.destroy();
    vb.destroy();
  });

  it("keeps typed text when the hosted editor is destroyed and a new one attaches to the same doc", async () => {
    const [a] = await cl.pairOf();
    await indexedNote(a, "hello\n");
    const first = hostedView(a, a.fs.text(path) ?? "");
    await settle(50);
    typeAt(first, "TYPED\n");
    const text = first.state.doc.toString();
    first.destroy();
    const second = hostedView(a, text);
    await settle(800);
    a.fs.userWrite(path, text);
    await settle(200);
    expect(second.state.doc.toString()).toContain("TYPED");
    second.destroy();
  });

  it("applies a disk edit made after the editor detached", async () => {
    const [a] = await cl.pairOf();
    await indexedNote(a, "hello\n");
    const first = hostedView(a, a.fs.text(path) ?? "");
    await settle(50);
    typeAt(first, "TYPED\n");
    const text = first.state.doc.toString();
    first.destroy();
    await settle(100);
    a.fs.userWrite(path, "hello\nDISK\n");
    await settle(200);
    const second = hostedView(a, text);
    await settle(800);
    expect(second.state.doc.toString()).toContain("DISK");
    second.destroy();
  });
});
