import { describe, expect, it } from "vitest";
import { gatedHttp, indexed, settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS } from "./support/fs";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

describe("a local attachment that was never synced and differs from the synced file", () => {
  it("becomes a conflict copy with a pending conflict, also after a failed download", async () => {
    const a = await cl.client("A");
    a.fs.userWrite("p.png", enc("from A"));
    await waitFor(() => indexed(a, "p.png"), "indexed on A");
    await settle();
    const fs = new FakeFS();
    fs.userWrite("p.png", enc("from B"));
    const gate = gatedHttp();
    gate.down = true;
    const b = await cl.client("B", { fs, http: gate.http, blobRetryMs: [3000] });
    await settle();
    gate.down = false;
    await waitFor(
      () => b.fs.text("p.png") === "from A" && b.fs.text("p (conflict B).png") === "from B",
      "both on B: " + b.fs.paths().join(),
    );
    await waitFor(() => b.engine.conflicts.pendingConflicts().length === 1, "pending conflict");
    expect(b.engine.conflicts.pendingConflicts()[0]).toMatchObject({ path: "p (conflict B).png", origPath: "p.png" });
  });
});
