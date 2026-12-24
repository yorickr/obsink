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
    expect(b.engine.pendingOldCopies()).toEqual([]);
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

  it("does not count a plugin file that stays because the plugin is off here", async () => {
    const asked: number[] = [];
    const overrides: Record<string, "on" | "off"> = {};
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", {
      syncPluginCode: true,
      pluginOverrides: (overrides.foo = "on") && overrides,
      massDelete: { fileCount: 1, percentMinFiles: 1000, percent: 100 },
      confirmMassDelete: async (count) => (asked.push(count), true),
    });
    const names = ["main.js", "manifest.json"].map((n) => ".obsidian/plugins/foo/" + n);
    a.fs.userWrite(names[0]!, "code");
    a.fs.userWrite(names[1]!, JSON.stringify({ id: "foo", version: "1.0.0" }));
    await waitFor(() => names.every((n) => b.fs.files.has(n) && indexed(b, n)), "plugin on B");
    await settle();
    const ids = names.map((n) => fileId(b, n));
    overrides.foo = "off";

    await a.engine.bundles.deletePlugin("foo");
    await waitFor(() => ids.every((id) => (b.engine as any).files.get(id).deleted), "deletes on B");
    await sleep(1000);
    expect(asked).toEqual([]);
    expect(names.every((n) => b.fs.files.has(n))).toBe(true);
  });

  it("does not count a delete that waits for an unsent index change", async () => {
    const asked: number[] = [];
    const a = await cl.client("A");
    const b = await cl.client("B", {
      massDelete: { fileCount: 0, percentMinFiles: 1000, percent: 100 },
      confirmMassDelete: async (count) => (asked.push(count), true),
    });
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n" && indexed(b, "n.md"), "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "n.md");
    engine.state.file(id).pendingVer = 1;

    expect(await engine.guardRemoteDeletes([{ file: id, deleted: true, rev: engine.files.get(id).rev + 1 }])).toBe(
      true,
    );
    expect(asked).toEqual([]);
  });

  it("forgets the content of a deleted file that this device does not sync", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "base\n");
    await waitFor(() => b.fs.text("n.md") === "base\n", "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "n.md");
    engine.synced = (path: string) => path !== "n.md";

    a.fs.userRemove("n.md");
    await waitFor(() => engine.files.get(id).deleted, "delete on B");
    await sleep(500);
    expect(b.fs.text("n.md")).toBe("base\n");
    // A kept hash would delete the file again after a restore.
    expect(engine.state.doc(id).lastHash).toBeUndefined();
  });

  it("checks for an old copy after a delete of an edited file on an excluded path", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "n\n");
    a.fs.userWrite("m.md", "moved\n");
    await waitFor(() => b.fs.text("n.md") === "n\n" && b.fs.text("m.md") === "moved\n", "on B");
    await settle();
    const engine = b.engine as any;
    const id = fileId(b, "n.md");
    const synced = engine.synced;
    engine.synced = (path: string) => path !== "n.md";
    // The file of m.md is gone here, so the edited n.md looks moved from it.
    b.fs.files.delete("m.md");
    b.fs.files.set("n.md", { data: bytes("moved\n"), mtime: 1e6 });

    a.fs.userRemove("n.md");
    await waitFor(() => engine.files.get(id).deleted, "delete on B");
    await sleep(500);
    engine.synced = synced;
    b.fs.userWrite("n.md", "moved\n");
    await waitFor(() => !b.fs.files.has("n.md"), "old copy removed on B");
  });
});
