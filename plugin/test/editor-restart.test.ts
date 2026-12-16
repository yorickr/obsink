// @vitest-environment node
// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { bindingHost } from "../src/editor";
import { useCluster, type Cluster } from "./support/cluster";
import { indexed, settle, waitFor } from "./support/client";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of [
  "window",
  "document",
  "navigator",
  "Window",
  "HTMLElement",
  "Node",
  "Text",
  "Element",
  "getSelection",
  "MutationObserver",
  "getComputedStyle",
  "DOMParser",
] as const) {
  if (!(k in g)) g[k] = (dom.window as unknown as Record<string, unknown>)[k];
}

const path = "Daily/2026/12/09.md";
const user = { name: "phone", color: "#000" };

describe("editor open on a device that restarts", () => {
  const cl: Cluster = useCluster();

  it("keeps the remote edit that arrived while the editor was open but not saved to disk", async () => {
    const [desktop, phone1] = await cl.pairOf();
    desktop.fs.userWrite(path, "- [ ] old todo\n");
    await waitFor(() => indexed(phone1, path) && phone1.fs.text(path) === "- [ ] old todo\n", "note on phone");

    const view = new EditorView({
      state: EditorState.create({ doc: phone1.fs.text(path)!, extensions: [bindingHost] }),
      parent: document.body,
    });
    await phone1.engine.attachEditor(path, view, user, () => true);

    desktop.fs.userWrite(path, "- [x] old todo\n- [ ] new todo from desktop\n");
    await waitFor(
      () => view.state.doc.toString() === "- [x] old todo\n- [ ] new todo from desktop\n",
      "desktop edit in phone editor",
    );
    expect(phone1.fs.text(path)).toBe("- [ ] old todo\n");

    const phone = await cl.restartAs(phone1, phone1.fs);
    await waitFor(() => phone.engine.connected, "phone back");
    const reopened = new EditorView({
      state: EditorState.create({ doc: phone.fs.text(path)!, extensions: [bindingHost] }),
      parent: document.body,
    });
    await phone.engine.attachEditor(path, reopened, user, () => true);
    await settle(1500);

    expect(desktop.fs.text(path)).toBe("- [x] old todo\n- [ ] new todo from desktop\n");
    expect(phone.fs.text(path)).toBe("- [x] old todo\n- [ ] new todo from desktop\n");
  });
});
