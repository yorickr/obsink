import { describe, expect, it } from "vitest";
import { indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

describe("a rename of an attachment", () => {
  it("keeps the edit from another device", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("p.png", enc("v1"));
    await waitFor(() => b.fs.text("p.png") === "v1");
    await settle();
    await cl.offline(b);
    a.fs.userWrite("p.png", enc("v2 edited on A"));
    await settle(500);
    b.fs.userRename("p.png", "q.png");
    await sleep(600);
    b.engine.resume();
    for (const c of [a, b]) {
      await waitFor(() => c.fs.text("q.png") === "v2 edited on A", "new content under the new name");
      expect(c.fs.paths()).toEqual(["q.png"]);
    }
    expect(indexed(b, "q.png")).toBe(true);
  });
});
