import { describe, expect, it } from "vitest";
import { makeClient, settle, sleep, waitFor, indexed } from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS } from "./support/fs";

const cl = useCluster();

describe("a remote rename", () => {
  it("keeps a local file at the target as a conflict copy", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("x.md", "content of x\n");
    await waitFor(() => b.fs.text("x.md") === "content of x\n");
    await settle();
    await cl.offline(b);
    a.fs.userRename("x.md", "y.md");
    await waitFor(() => indexed(a, "y.md"));
    b.fs.userWrite("y.md", "B's own new note\n");
    await sleep(600);
    b.engine.resume();
    for (const c of [a, b]) {
      await waitFor(
        () => c.fs.text("y.md") === "content of x\n" && c.fs.text("y (conflict B).md") === "B's own new note\n",
        "both files on " + c.fs.paths().join(),
      );
      expect(c.fs.paths()).not.toContain("x.md");
    }
  });

  it("that fails is tried again at the next connect", async () => {
    let refuse = true;
    class RefusingFS extends FakeFS {
      async rename(from: string, to: string): Promise<void> {
        if (refuse && to === "y.md") throw new Error("refused");
        return super.rename(from, to);
      }
    }
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { fs: new RefusingFS() });
    cl.track(a, b);
    a.fs.userWrite("x.md", "content of x\n");
    await waitFor(() => b.fs.text("x.md") === "content of x\n");
    await settle();
    a.fs.userRename("x.md", "y.md");
    await waitFor(() => b.engine.pendingFailures().length === 1, "the failure shows");
    expect(b.engine.recByPath("x.md")).toBeDefined();
    refuse = false;
    await cl.offline(b);
    b.engine.resume();
    await waitFor(() => b.fs.text("y.md") === "content of x\n", "renamed on B");
    expect(b.fs.paths()).not.toContain("x.md");
    expect(b.engine.pendingFailures()).toEqual([]);
  });
});
