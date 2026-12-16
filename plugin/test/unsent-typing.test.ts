import { describe, expect, it } from "vitest";
import { fileId, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("typing in an open note during the catch-up", () => {
  it("does not mark the offline text as sent", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n");
    await settle();
    const doc = await a.engine.loadDoc(fileId(a, "n.md"));
    doc.bound = { handle: { destroy() {} } };
    const text = doc.ydoc.getText("body");
    const type = (s: string) => doc.ydoc.transact(() => text.insert(text.length, s), "editor");
    await cl.offline(a);
    type("typed offline\n");
    const engine = a.engine as any;
    const real = engine.pushLocal.bind(engine);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    engine.pushLocal = async (alive: any) => (await gate, real(alive));
    a.engine.resume();
    await waitFor(() => a.engine.connected);
    await sleep(200);
    type("typed during the catch-up\n");
    await sleep(500);
    release();
    await waitFor(
      () => b.fs.text("n.md") === "base\ntyped offline\ntyped during the catch-up\n",
      "all text on B: " + JSON.stringify(b.fs.text("n.md")),
    );
    expect(b.fs.text("n.md")).toContain("typed offline");
  });
});
