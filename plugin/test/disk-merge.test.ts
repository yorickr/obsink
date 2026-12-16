import { describe, expect, it } from "vitest";
import { settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("a disk edit before a remote change is written", () => {
  it("keeps both changes", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "one\ntwo\nthree\n");
    await waitFor(() => b.fs.text("n.md") === "one\ntwo\nthree\n");
    await settle();
    const engine = b.engine as any;
    const real = engine.scheduleReconcile.bind(engine);
    engine.scheduleReconcile = () => {};
    a.fs.userWrite("n.md", "one REMOTE\ntwo\nthree\n");
    await sleep(800);
    engine.scheduleReconcile = real;
    b.fs.userWrite("n.md", "one\ntwo\nthree LOCAL\n");
    for (const c of [a, b])
      await waitFor(
        () => c.fs.text("n.md") === "one REMOTE\ntwo\nthree LOCAL\n",
        "both edits: " + JSON.stringify(c.fs.text("n.md")),
      );
  });
});
