import { describe, expect, it } from "vitest";
import { fileId, gatedHttp, indexed, settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

const names = ["mass/a.png", "mass/b.png", "mass/c.png"];
const massDelete = { fileCount: 2, percentMinFiles: 1000, percent: 100 };

describe("mass delete count", () => {
  it("does not count a delete of a file that was never on the disk", async () => {
    const gate = gatedHttp();
    gate.down = true;
    const asked: number[] = [];
    const a = await cl.client("A");
    const b = await cl.client("B", {
      http: gate.http,
      massDelete,
      confirmMassDelete: async (count) => (asked.push(count), true),
    });
    for (const n of names) a.fs.userWrite(n, "body of " + n);
    await waitFor(() => names.every((n) => indexed(b, n)), "records on B");
    const ids = names.map((n) => fileId(b, n));
    expect(names.some((n) => b.fs.files.has(n))).toBe(false);

    for (const n of names) a.fs.userRemove(n);
    await waitFor(() => ids.every((id) => (b.engine as any).files.get(id).deleted), "deletes on B");
    await sleep(1000);
    expect(asked).toEqual([]);
  });

  it("does not count a delete of a file with an unsent edit", async () => {
    const asked: number[] = [];
    const a = await cl.client("A");
    const b = await cl.client("B", { massDelete, confirmMassDelete: async (count) => (asked.push(count), true) });
    for (const n of names) a.fs.userWrite(n, "body of " + n);
    await waitFor(() => names.every((n) => b.fs.files.has(n) && indexed(b, n)), "files on B");
    await settle();
    const ids = names.map((n) => fileId(b, n));
    // An edit that B has not seen yet, so it is not sent.
    for (const n of names) b.fs.files.set(n, { data: new TextEncoder().encode("edit of " + n), mtime: 1e6 });

    for (const n of names) a.fs.userRemove(n);
    await waitFor(() => ids.every((id) => (b.engine as any).files.get(id).deleted), "deletes on B");
    await sleep(1000);
    expect(asked).toEqual([]);
  });

  it("does not count an old delete that arrives again", async () => {
    const asked: number[] = [];
    const a = await cl.client("A");
    const b = await cl.client("B", { massDelete, confirmMassDelete: async (count) => (asked.push(count), true) });
    for (const n of names) a.fs.userWrite(n, "body of " + n);
    await waitFor(() => names.every((n) => b.fs.files.has(n) && indexed(b, n)), "files on B");
    await settle();
    const engine = b.engine as any;
    const old = names.map((n) => ({ file: fileId(b, n), deleted: true, rev: engine.files.get(fileId(b, n)).rev }));

    expect(await engine.guardRemoteDeletes(old)).toBe(true);
    expect(asked).toEqual([]);
  });
});
