import { describe, expect, it } from "vitest";
import { makeClient, settle, waitFor, indexed, type TestClient } from "./support/client";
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

/** A vault that refuses a `?` in a name, like Obsidian, while `refuses` is true. */
class PickyFS extends FakeFS {
  refuses = true;

  async write(p: string, c: string, base?: string): Promise<boolean> {
    if (this.refuses && p.includes("?")) throw new Error("File name cannot contain ?");
    return super.write(p, c, base);
  }
}

describe("a failed note in a resync", () => {
  async function setup() {
    const a = await makeClient(cl.server, "A", cl.master);
    cl.track(a);
    a.fs.userWrite("why?.md", "question");
    await waitFor(() => indexed(a, "why?.md"), "uploaded");
    await settle(300);
    const fs = new PickyFS();
    const b = await makeClient(cl.server, "B", cl.master, { fs });
    cl.track(b);
    await waitFor(
      () => b.engine.pendingFailures().length === 1 && b.engine.summary().status === "connected",
      "the resync finished with one failure",
    );
    return { a, b, fs };
  }

  it("is listed and syncs on a new try", async () => {
    const { b, fs } = await setup();
    const [failure] = b.engine.pendingFailures();
    expect(failure.path).toBe("why?.md");
    expect(failure.message).toContain("cannot contain");
    expect(b.engine.activity().some((e) => e.kind === "error" && e.path === "why?.md")).toBe(true);
    expect(b.engine.summary().failed).toBe(1);
    fs.refuses = false;
    await b.engine.retryFailure(failure.file);
    expect(fs.text("why?.md")).toBe("question");
    expect(b.engine.pendingFailures()).toEqual([]);
  });

  it("is tried again after a restart", async () => {
    const { b, fs } = await setup();
    await b.stop();
    fs.refuses = false;
    const again = await makeClient(cl.server, "B", cl.master, { fs, vaultId: b.vaultId });
    cl.track(again);
    await waitFor(() => fs.text("why?.md") === "question", "written at the next connect");
    expect(again.engine.pendingFailures()).toEqual([]);
  });

  it("can be renamed on all devices", async () => {
    const { a, b, fs } = await setup();
    const [failure] = b.engine.pendingFailures();
    const name = b.engine.proposedName(failure.path);
    expect(name).toBe("why.md");
    await b.engine.renameFailure(failure.file, name);
    expect(fs.text("why.md")).toBe("question");
    expect(b.engine.pendingFailures()).toEqual([]);
    await waitFor(() => a.fs.text("why.md") === "question" && !a.fs.files.has("why?.md"), "renamed on A");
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

  it("of this device go through the mass delete check", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `mass/n${i}.md`);
    const calls: unknown[][] = [];
    const a = await makeClient(cl.server, "A", cl.master, {
      confirmMassDelete: async (...args) => {
        calls.push(args);
        return false;
      },
    });
    const b = await makeClient(cl.server, "B", cl.master);
    cl.track(a, b);
    for (const name of names) a.fs.userWrite(name, name);
    await waitFor(() => names.every((name) => b.fs.text(name) === name), "files on B");
    await settle(300);
    for (const name of names) a.fs.userRemove(name);
    await waitFor(() => a.details.includes("error:stopped: mass delete"), "stopped status");
    expect(calls).toEqual([[25, 25, "local deletes"]]);
    expect(names.every((name) => b.fs.files.has(name))).toBe(true);
  });

  const held = (c: TestClient) => (c.engine as any).liveBatch.length as number;

  it("that wait are not lost when the device stops after its own change", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("gone.md", "gone");
    await waitFor(() => b.fs.text("gone.md") === "gone", "file on B");
    await settle(300);
    a.fs.userRemove("gone.md");
    await waitFor(() => held(b) > 0, "delete held on B");
    b.fs.userWrite("own.md", "own");
    await waitFor(() => indexed(b, "own.md"), "B's note acked");
    await b.stop();
    const auth = (b.engine as any).o.auth;
    cl.track(await makeClient(cl.server, "B", cl.master, { fs: b.fs, vaultId: b.vaultId, auth }));
    await waitFor(() => !b.fs.files.has("gone.md"), "delete applied after the restart");
  });

  it("that wait count once when the index is pulled again", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `n${i}.md`);
    const calls: unknown[][] = [];
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, {
      massDelete: { fileCount: 3, percentMinFiles: 100, percent: 100 },
      confirmMassDelete: async (...args) => {
        calls.push(args);
        return false;
      },
    });
    cl.track(a, b);
    for (const name of names) a.fs.userWrite(name, name);
    await waitFor(() => names.every((name) => b.fs.text(name) === name), "files on B");
    await settle(300);
    a.fs.userRemove(names[0]);
    a.fs.userRemove(names[1]);
    await waitFor(() => held(b) === 2, "deletes held on B");
    await (b.engine as any).pullIndex();
    await settle(800);
    expect(calls).toEqual([]);
    expect(b.fs.files.has(names[0])).toBe(false);
  });
});
