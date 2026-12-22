import { describe, expect, it } from "vitest";
import { fileId, gatedHttp, indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const bytes = (text: string) => new TextEncoder().encode(text);

describe("remote delete", () => {
  it("keeps an attachment that was never synced", async () => {
    const gate = gatedHttp();
    gate.down = true;
    const a = await cl.client("A");
    const b = await cl.client("B", { http: gate.http });
    a.fs.userWrite("x.png", "theirs");
    await waitFor(() => indexed(b, "x.png"), "record on B");
    await settle();
    const id = fileId(b, "x.png");
    b.fs.files.set("x.png", { data: bytes("mine"), mtime: 1 });

    a.fs.userRemove("x.png");
    await waitFor(() => (b.engine as any).files.get(id).deleted, "delete on B");
    await sleep(500);
    expect(b.fs.text("x.png")).toBe("mine");
  });

  it("does not bring back a file that was deleted here too", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n", "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "n.md");
    // An edit that is not sent, then a delete of the file that B has not seen yet.
    engine.canPush = () => false;
    void engine.state.setDirty(id, true);
    b.fs.files.delete("n.md");

    a.fs.userRemove("n.md");
    await waitFor(() => engine.files.get(id).deleted, "delete on B");
    await sleep(500);
    expect(b.fs.text("n.md")).toBeUndefined();
  });

  it("uploads a kept attachment without the old copy question", async () => {
    const gate = gatedHttp();
    const a = await cl.client("A");
    const b = await cl.client("B", { http: gate.http });
    a.fs.userWrite("x.png", "one");
    await waitFor(() => b.fs.text("x.png") === "one", "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "x.png");
    const first = engine.files.get(id).blob;

    gate.down = true;
    a.fs.userWrite("x.png", "two");
    await waitFor(() => engine.files.get(id).blob !== first, "new blob on B");
    await settle();
    // B makes the same change before it gets the one of A.
    b.fs.files.set("x.png", { data: bytes("two"), mtime: 1 });
    gate.down = false;

    a.fs.userRemove("x.png");
    await waitFor(() => a.fs.text("x.png") === "two", "uploaded again");
    expect(b.engine.pendingOld.size).toBe(0);
  });

  it("tries the delete again when the file cannot be removed", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n", "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "n.md");
    const remove = b.fs.remove.bind(b.fs);
    let failed = 0;
    b.fs.remove = async () => {
      failed++;
      throw new Error("busy");
    };

    a.fs.userRemove("n.md");
    await waitFor(() => failed > 0, "remove tried");
    await sleep(500);
    expect(engine.files.get(id).deleted).toBe(false);

    b.fs.remove = remove;
    await engine.requestIndex(engine.indexRev);
    await waitFor(() => !b.fs.files.has("n.md"), "removed on B");
    expect(a.fs.files.has("n.md")).toBe(false);
  });
});
