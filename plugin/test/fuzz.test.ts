import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { makeClient, waitFor, settle, indexed, livePaths, type TestClient } from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS, FoldingFS } from "./support/fs";
import { converged, folded } from "./support/converge";

const cl = useCluster();

describe("concurrent edits", () => {
  it("reports no unsynced file after a note is created and deleted while offline", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    a.fs.userWrite("keep.md", "keep");
    await waitFor(() => b.fs.text("keep.md") === "keep" && indexed(b, "keep.md"), "base on B");
    await cl.offline(b);
    b.fs.userWrite("gone.md", "short lived");
    await settle(100);
    b.fs.userRemove("gone.md");
    await settle(400);
    b.engine.resume();
    await waitFor(() => b.engine.connected, "B connected");
    await settle(1500);
    expect(a.fs.paths()).toEqual(["keep.md"]);
    expect(b.engine.summary().unsynced).toBe(0);
  });

  it("duplicates the replaced text when two devices rewrite the same large note", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    const base = Array.from({ length: 150 }, (_, i) => `alpha beta gamma ${i}`).join("\n") + "\n";
    a.fs.userWrite("big.md", base);
    await waitFor(() => b.fs.text("big.md") === base && indexed(b, "big.md"), "base on B");
    await settle(300);
    await cl.offline(a, b);
    a.fs.userWrite("big.md", base.replaceAll("alpha", "ALPHA"));
    b.fs.userWrite("big.md", base.replaceAll("alpha", "first"));
    await settle(400);
    cl.resumeAll(a, b);
    await converged([a, b]);
    const lines = a.fs.text("big.md")!.split("\n").filter(Boolean);
    expect(lines.length).toBe(150);
    expect(
      lines.every((l) => l.includes("ALPHA") && l.includes("first") && l.endsWith(" beta gamma " + l.split(" ").pop())),
    ).toBe(true);
    expect(a.fs.text("big.md")!.length).toBeGreaterThan(base.length);
  });

  it("replaces the middle section whole above DIFF_LIMIT, so both rewrites stay", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    const base = Array.from({ length: 9000 }, (_, i) => `line ${i} of a very long note`).join("\n") + "\n";
    expect(base.length * 2).toBeGreaterThan(400_000);
    a.fs.userWrite("huge.md", base);
    await waitFor(() => b.fs.text("huge.md") === base && indexed(b, "huge.md"), "base on B");
    await settle(300);
    await cl.offline(a, b);
    const left = base.replaceAll("line", "LINE");
    const right = base.replaceAll("line", "> line");
    a.fs.userWrite("huge.md", left);
    b.fs.userWrite("huge.md", right);
    await settle(1000);
    cl.resumeAll(a, b);
    await converged([a, b]);
    const merged = a.fs.text("huge.md")!;
    expect(merged.length).toBeGreaterThan(base.length * 1.9);
    expect(merged.includes("LINE 0")).toBe(true);
    expect(merged.includes("> line 0")).toBe(true);
  });

  it("keeps all 100 notes when two offline devices create 50 notes with the same paths", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    await cl.offline(a, b);
    for (let i = 0; i < 50; i++) {
      a.fs.userWrite(`same/n${i}.md`, `from A ${i}`);
      b.fs.userWrite(`same/n${i}.md`, `from B ${i}`);
    }
    await settle(1500);
    a.engine.resume();
    await waitFor(() => livePaths(a).length === 50 && a.engine.files.values().every((r) => r.rev > 0), "A indexed");
    b.engine.resume();
    await waitFor(() => a.fs.paths().length === 100 && b.fs.paths().length === 100, "100 notes on both");
    await converged([a, b]);
    const texts = a.fs.paths().map((p) => a.fs.text(p)!);
    for (let i = 0; i < 50; i++) {
      expect(texts).toContain(`from A ${i}`);
      expect(texts).toContain(`from B ${i}`);
    }
    expect(new Set(folded(a.fs.paths())).size).toBe(100);
    expect(a.fs.paths().filter((p) => p.includes("(conflict B)")).length).toBe(50);
  });

  it("keeps both texts when a fresh device holds a note at the path of a synced note", async () => {
    const fb = new FakeFS();
    const [a] = await cl.group(["A"]);
    a.fs.userWrite("fresh.md", "from A");
    await waitFor(() => indexed(a, "fresh.md"), "A indexed");
    fb.userWrite("fresh.md", "from B");
    const b = await makeClient(cl.server, "B", cl.master, { fs: fb });
    cl.track(b);
    await waitFor(() => a.fs.paths().length === 2 && b.fs.paths().length === 2, "both notes on both devices");
    await converged([a, b]);
    expect(
      a.fs
        .paths()
        .map((p) => a.fs.text(p))
        .sort(),
    ).toEqual(["from A", "from B"]);
  });

  it("syncs the rename of a folder with 1000 files", async () => {
    const fa = new FakeFS();
    for (let i = 0; i < 1000; i++) fa.userWrite(`dir/f${i}.md`, `note ${i}`);
    const a = await makeClient(cl.server, "A", cl.master, { fs: fa });
    const b = await makeClient(cl.server, "B", cl.master);
    cl.track(a, b);
    await waitFor(
      () =>
        b.fs.paths().length === 1000 && livePaths(b).length === 1000 && b.engine.files.values().every((r) => r.rev > 0),
      "1000 notes on B",
    );
    await settle(500);
    for (let i = 0; i < 1000; i++) a.fs.userRename(`dir/f${i}.md`, `dir2/f${i}.md`);
    await waitFor(
      () => b.fs.paths().length === 1000 && b.fs.paths().every((p) => p.startsWith("dir2/")),
      "renamed on B",
    );
    expect(b.fs.text("dir2/f999.md")).toBe("note 999");
    expect(a.fs.paths().every((p) => p.startsWith("dir2/"))).toBe(true);
  });

  it("syncs both notes when a case-sensitive device holds two names that fold to one", async () => {
    const fa = new FakeFS();
    fa.userWrite("Dup.md", "upper");
    fa.userWrite("dup.md", "lower");
    const a = await makeClient(cl.server, "A", cl.master, { fs: fa });
    const b = await makeClient(cl.server, "B", cl.master, { fs: new FoldingFS() });
    cl.track(a, b);
    await waitFor(() => b.fs.paths().length === 2, "two notes on B");
    await settle(1000);
    expect(
      b.fs
        .paths()
        .map((p) => b.fs.text(p))
        .sort(),
    ).toEqual(["lower", "upper"]);
    expect(new Set(folded(b.fs.paths())).size).toBe(2);
  });

  it("applies a case-only rename on a case-sensitive and on a case-insensitive device", async () => {
    const [a, b] = await cl.group(["A", "B"], [new FakeFS(), new FoldingFS()]);
    a.fs.userWrite("Note.md", "content");
    await waitFor(() => b.fs.text("Note.md") === "content" && indexed(b, "Note.md"), "base on B");
    await settle(300);
    a.fs.userRename("Note.md", "note.md");
    await waitFor(
      () => b.fs.paths().join() === "note.md" && a.fs.paths().join() === "note.md",
      "case-only rename from A on B",
    );
    await settle(300);
    b.fs.userRename("note.md", "NOTE.md");
    await waitFor(
      () => a.fs.paths().join() === "NOTE.md" && b.fs.paths().join() === "NOTE.md",
      "case-only rename from B on A",
    );
    expect(a.fs.text("NOTE.md")).toBe("content");
    expect(livePaths(a)).toEqual(["NOTE.md"]);
  });

  it("keeps one of the two arrays when both devices change the same tags list", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    const doc = (tags: string) => `---\ntags: [${tags}]\n---\nbody\n`;
    a.fs.userWrite("fm.md", doc("a"));
    await waitFor(() => !!b.fs.text("fm.md") && indexed(b, "fm.md"), "base on B");
    const wins = { A: 0, B: 0 };
    let current = "a";
    for (let round = 0; round < 8; round++) {
      await settle(300);
      await cl.offline(a, b);
      a.fs.userWrite("fm.md", doc(`${current}, ax${round}`));
      b.fs.userWrite("fm.md", doc(`${current}, bx${round}`));
      await settle(400);
      cl.resumeAll(a, b);
      const tagsOf = (c: TestClient): string => {
        try {
          return JSON.stringify(parse(c.fs.text("fm.md")!.split("---")[1]).tags);
        } catch {
          return "";
        }
      };
      await waitFor(
        () =>
          tagsOf(a) !== "" &&
          tagsOf(a) === tagsOf(b) &&
          [a, b].every((c) => c.engine.connected && c.engine.summary().working === 0),
        `tags equal in round ${round}`,
      );
      await settle(500);
      expect(tagsOf(a)).toBe(tagsOf(b));
      const tags: string[] = parse(a.fs.text("fm.md")!.split("---")[1]).tags;
      const hasA = tags.includes(`ax${round}`);
      const hasB = tags.includes(`bx${round}`);
      expect(hasA !== hasB).toBe(true);
      wins[hasA ? "A" : "B"]++;
      current = tags.join(", ");
    }
    expect(wins.A + wins.B).toBe(8);
  });
});
