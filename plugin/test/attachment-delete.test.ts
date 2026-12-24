import { describe, expect, it } from "vitest";
import { settle, waitFor, indexed } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

describe("a local delete of attachments that changed on another device", () => {
  it("goes through the mass delete check", async () => {
    const asked: number[] = [];
    const names = ["a.png", "b.png", "c.png"];
    const a = await cl.client("A");
    const b = await cl.client("B", {
      massDelete: { fileCount: 2, percentMinFiles: 1000, percent: 100 },
      confirmMassDelete: async (count) => (asked.push(count), true),
    });
    for (const n of names) a.fs.userWrite(n, enc("v1 " + n));
    await waitFor(() => names.every((n) => b.fs.files.has(n) && indexed(b, n)), "files on B");
    await settle();
    await cl.offline(b);
    for (const n of names) b.fs.files.delete(n);
    for (const n of names) a.fs.userWrite(n, enc("v2 " + n));
    await settle();
    cl.resumeAll(b);
    await waitFor(() => asked.length > 0 && names.every((n) => !a.fs.files.has(n)), "asked and deleted");
    expect(asked).toEqual([3]);
  });
});
