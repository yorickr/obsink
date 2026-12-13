import { describe, expect, it } from "vitest";
import { indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("the saved index rev", () => {
  it("does not pass an entry that waits when the server confirms an own change", async () => {
    const [a, b] = await cl.pairOf();
    const engine = b.engine as any;
    await settle();
    const stuck = new Promise<void>(() => {});
    engine.inbox = stuck;
    a.fs.userWrite("fromA.md", "a\n");
    await waitFor(() => indexed(a, "fromA.md"));
    await sleep(300);
    b.fs.userWrite("fromB.md", "b\n");
    await waitFor(() => indexed(b, "fromB.md"));
    await sleep(300);
    const rev = a.engine.recByPath("fromA.md")!.rev;
    const saved = await b.kv.get<number>("meta:indexRev");
    // The blocked queue goes before the check, or a failure hangs in the cleanup.
    engine.inbox = Promise.resolve();
    engine.tasks.clear();
    expect(saved).toBeLessThan(rev);
  });

  it("does not pass a failed entry, so the next connect applies it", async () => {
    const [a, b] = await cl.pairOf();
    const engine = b.engine as any;
    const real = engine.applyEntry.bind(engine);
    let failed = 0;
    engine.applyEntry = async (entry: any) => {
      if (!failed++) throw new Error("boom");
      return real(entry);
    };
    a.fs.userWrite("first.md", "1\n");
    await waitFor(() => failed === 1);
    a.fs.userWrite("second.md", "2\n");
    await waitFor(() => b.fs.text("second.md") === "2\n");
    await cl.offline(b);
    b.engine.resume();
    await waitFor(() => b.fs.text("first.md") === "1\n", "first.md on B");
  });
});
