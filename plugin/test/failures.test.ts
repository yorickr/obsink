import { describe, expect, it } from "vitest";
import { makeClient, settle, waitFor, indexed } from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS } from "./support/fs";

const cl = useCluster();
const picture = new Uint8Array(3000).map((_, i) => i % 251);

/** A vault where every write of `path` fails, as on a full disk or with a name that the system refuses. */
class FailingFS extends FakeFS {
  failed = 0;

  constructor(private path: string) {
    super();
  }

  async writeBinary(p: string, d: Uint8Array): Promise<void> {
    if (p !== this.path) return super.writeBinary(p, d);

    this.failed++;
    throw new Error("disk full");
  }
}

describe("a failed write", () => {
  it("of an attachment does not delete it on the other devices", async () => {
    const fs = new FailingFS("att/pic.png");
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { fs });
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    a.fs.userWrite("att/pic.png", picture);
    await waitFor(() => fs.failed > 0, "the write failed");
    await settle(300);
    await b.engine.scan();
    await settle(500);
    expect(a.fs.files.has("att/pic.png")).toBe(true);
  });

  it("does not stop the sync of the other entries and of offline edits", async () => {
    const fs = new FailingFS("att/pic.png");
    const a = await makeClient(cl.server, "A", cl.master);
    cl.track(a);
    a.fs.userWrite("att/pic.png", picture);
    a.fs.userWrite("after.md", "after the picture");
    await waitFor(() => indexed(a, "att/pic.png") && indexed(a, "after.md"), "uploaded");
    await settle(300);
    fs.userWrite("offline.md", "written offline");
    const b = await makeClient(cl.server, "B", cl.master, { fs });
    cl.track(b);
    await waitFor(() => fs.failed > 0, "the write failed");
    await waitFor(() => a.fs.text("offline.md") === "written offline", "offline note on A");
    await waitFor(() => b.fs.text("after.md") === "after the picture", "later entry on B");
  });
});

describe("live deletes", () => {
  it("go through the mass delete check", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `mass/n${i}.md`);
    const calls: unknown[][] = [];
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, {
      confirmMassDelete: async (...args) => {
        calls.push(args);
        return false;
      },
    });
    cl.track(a, b);
    for (const name of names) a.fs.userWrite(name, name);
    await waitFor(() => names.every((name) => b.fs.text(name) === name), "files on B");
    await settle(300);
    for (const name of names) a.fs.userRemove(name);
    await waitFor(() => b.details.includes("error:stopped: mass delete"), "stopped status");
    expect(calls).toEqual([[25, 25, "remote deletes"]]);
    expect(names.every((name) => b.fs.files.has(name))).toBe(true);
  });
});
