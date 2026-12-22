import { describe, expect, it } from "vitest";
import { makeClient, settle, sleep, waitFor, indexed } from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS, FoldingFS } from "./support/fs";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

/** A writes `x.<ext>` and renames it to `y.<ext>` while B, offline, gets its own file there. */
async function renameOntoNewFile(ext: string, theirs: string, mine: Uint8Array) {
  const [a, b] = await cl.pairOf();
  a.fs.userWrite("x." + ext, theirs);
  await waitFor(() => b.fs.text("x." + ext) === theirs);
  await settle();
  await cl.offline(b);
  a.fs.userRename("x." + ext, "y." + ext);
  await waitFor(() => indexed(a, "y." + ext));
  b.fs.userWrite("y." + ext, mine);
  await sleep(600);
  b.engine.resume();
  return [a, b];
}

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

  it.each([
    ["a byte that is not UTF-8", "md", "a \uFFFD\n", new Uint8Array([0x61, 0x20, 0xfe, 0x0a])],
    ["a byte order mark", "json", '{\n  "a": 1\n}', enc('\uFEFF{\n  "a": 1\n}')],
    // Both numbers are the same JavaScript number.
    ["a long number", "json", '{\n  "id": 12345678901234568\n}', enc('{\n  "id": 12345678901234567\n}')],
    ["a byte order mark and other keys", "yaml", "a: 1\n", enc("\uFEFFb: 2\n")],
  ])("keeps a local file that differs from the renamed one by %s", async (_, ext, theirs, mine) => {
    const [, b] = await renameOntoNewFile(ext, theirs, mine);
    const copy = `y (conflict B).${ext}`;
    await waitFor(() => b.fs.files.has(copy), "a copy on " + b.fs.paths().join());
    expect(b.fs.files.get(copy)!.data).toEqual(mine);
    expect(b.fs.text("y." + ext)).toBe(theirs);
  });

  it("names the conflict copy after the local file, also when the case of its name differs", async () => {
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { fs: new FoldingFS() });
    cl.track(a, b);
    a.fs.userWrite("x.md", "content of x\n");
    await waitFor(() => b.fs.text("x.md") === "content of x\n");
    await settle();
    await cl.offline(b);
    a.fs.userRename("x.md", "Y.md");
    await waitFor(() => indexed(a, "Y.md"));
    b.fs.userWrite("y.md", "B's own new note\n");
    await sleep(600);
    b.engine.resume();
    await waitFor(() => b.fs.paths().some((p) => p.includes("conflict B")), "a copy on " + b.fs.paths().join());
    expect(b.fs.paths()).toEqual(["Y.md", "y (conflict B).md"]);
  });

  it("does not replace a file without a record with the conflict copy", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("x.md", "content of x\n");
    await waitFor(() => b.fs.text("x.md") === "content of x\n");
    await settle();
    await cl.offline(b);
    a.fs.userRename("x.md", "y.md");
    await waitFor(() => indexed(a, "y.md"));
    // No file event, so the engine does not know the file.
    b.fs.files.set("y (conflict B).md", { data: enc("an older copy\n"), mtime: 1 });
    b.fs.userWrite("y.md", "B's own new note\n");
    await sleep(600);
    b.engine.resume();
    await waitFor(() => b.fs.text("y (conflict B 2).md") === "B's own new note\n", "a copy on " + b.fs.paths().join());
    expect(b.fs.text("y (conflict B).md")).toBe("an older copy\n");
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
