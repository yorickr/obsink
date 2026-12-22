import { describe, expect, it } from "vitest";
import { waitFor, settle, indexed } from "./support/client";
import { useCluster, clashBetween, conflictBetween } from "./support/cluster";

const cl = useCluster();

const names = (c: { fs: { files: Map<string, unknown> } }, stem: string) =>
  [...c.fs.files.keys()].filter((p) => p.startsWith(stem)).sort();

describe("path conflicts", () => {
  it("identical notes at the same path make no conflict copy", async () => {
    const [a, b] = await cl.pairOf();
    await clashBetween(a, b, "same.md", "same text\n", "same text\n");
    await settle(2500);
    for (const c of [a, b]) {
      expect(names(c, "same")).toEqual(["same.md"]);
      expect(c.fs.text("same.md")).toBe("same text\n");
      expect(c.engine.conflicts.pendingConflicts()).toEqual([]);
    }
  });

  it("different notes keep both files and record a pending conflict", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    expect(a.engine.conflicts.pendingConflicts()).toEqual([]);
    const pending = b.engine.conflicts.pendingConflicts();
    expect(pending).toHaveLength(1);
    expect(pending[0].origPath).toBe("same.md");
    expect(pending[0].path).toBe("same (conflict B).md");
    await waitFor(() => names(a, "same").length === 2, "conflict copy on A");
    const t = await b.engine.conflicts.conflictTexts(pending[0].file);
    expect(t).toEqual({ mine: "from B", theirs: "from A" });
  });

  it("keep mine puts my file back at the original path on both devices", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    await waitFor(() => names(a, "same").length === 2, "conflict copy on A");
    await b.engine.conflicts.resolveConflict(b.engine.conflicts.pendingConflicts()[0].file, "mine");
    await waitFor(() => names(a, "same").length === 1 && names(b, "same").length === 1, "one file each");
    await waitFor(() => a.fs.text("same.md") === "from B" && b.fs.text("same.md") === "from B", "my content");
    expect(b.engine.conflicts.pendingConflicts()).toEqual([]);
  });

  it("keep theirs deletes the conflict copy on both devices", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    await waitFor(() => names(a, "same").length === 2, "conflict copy on A");
    await b.engine.conflicts.resolveConflict(b.engine.conflicts.pendingConflicts()[0].file, "theirs");
    await waitFor(() => names(a, "same").length === 1 && names(b, "same").length === 1, "one file each");
    expect(a.fs.text("same.md")).toBe("from A");
    expect(b.fs.text("same.md")).toBe("from A");
    expect(b.engine.conflicts.pendingConflicts()).toEqual([]);
  });

  it("keep both keeps the files and clears the entry", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    await b.engine.conflicts.resolveConflict(b.engine.conflicts.pendingConflicts()[0].file, "both");
    expect(b.engine.conflicts.pendingConflicts()).toEqual([]);
    await settle(500);
    expect(names(b, "same")).toHaveLength(2);
  });

  it("the entry clears when the other device deletes the file at the original path", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    await waitFor(() => names(a, "same").length === 2, "conflict copy on A");
    a.fs.userRemove("same.md");
    await waitFor(() => b.engine.conflicts.pendingConflicts().length === 0, "entry cleared");
  });

  it("json files at the same path merge their keys", async () => {
    const [a, b] = await cl.pairOf();
    await clashBetween(a, b, "data.json", '{"a": 1}\n', '{"b": 2}\n');
    const merged = (c: typeof a) => {
      try {
        const o = JSON.parse(c.fs.text("data.json") ?? "");
        return o.a === 1 && o.b === 2;
      } catch {
        return false;
      }
    };
    await waitFor(() => merged(a) && merged(b), "merged keys on both devices");
    expect(names(a, "data")).toEqual(["data.json"]);
    expect(names(b, "data")).toEqual(["data.json"]);
  });

  it("does not move a json file aside when a reconcile runs while the device adopts the other file", async () => {
    const [a, b] = await cl.pairOf();
    const engine = b.engine as any;
    const forget = engine.conflicts.forgetUnsynced.bind(engine.conflicts);
    engine.conflicts.forgetUnsynced = async (mine: unknown) => {
      await forget(mine);
      const other = b.engine.files.values().find((r) => r.path === "data.json")!;
      await engine.pullDoc(other.file);
      await engine.reconcile(other.file);
    };
    await clashBetween(a, b, "data.json", '{"a": 1}\n', '{"b": 2}\n');
    await waitFor(() => !!b.fs.text("data.json")?.includes('"a"'), "A's key on B");
    await settle(1000);
    expect(names(b, "data")).toEqual(["data.json"]);
    expect(JSON.parse(b.fs.text("data.json")!)).toEqual({ a: 1, b: 2 });
  });

  it("does not move a new file aside when a second change arrives before its content is loaded", async () => {
    const a = await cl.client("A");
    const engine = a.engine as any;
    const persist = engine.state.saveRec.bind(engine.state);
    let second: Promise<void> | undefined;
    engine.state.saveRec = async (rec: { file: string }) => {
      engine.state.saveRec = persist;
      await persist(rec);
      second = engine.reconcile(rec.file);
    };
    a.fs.userWrite("list.json", '["foo"]\n');
    await waitFor(() => indexed(a, "list.json"), "file indexed");
    await second;
    await settle();
    expect(names(a, "list")).toEqual(["list.json"]);
    expect(JSON.parse(a.fs.text("list.json")!)).toEqual(["foo"]);
  });

  async function renameThenClash(path: string, to: string, textB: string, text = '{"a": 1}\n') {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite(path, text);
    const squeezed = (t: string | undefined) => t?.replace(/\s/g, "");
    await waitFor(() => squeezed(b.fs.text(path)) === squeezed(text), "file on B");
    a.engine.pause();
    b.engine.pause();
    await settle(200);
    a.fs.userRename(path, to);
    b.fs.userWrite(to, textB);
    await settle(300);
    b.engine.resume();
    await waitFor(() => indexed(b, to), "B indexed");
    a.engine.resume();
    return [a, b] as const;
  }

  it("adopting an uploaded json file deletes its old file ID on the server", async () => {
    const [a, b] = await renameThenClash("old.json", "settings.json", '{"b": 2}\n');
    const merged = (c: typeof a) => {
      try {
        const o = JSON.parse(c.fs.text("settings.json") ?? "");
        return o.a === 1 && o.b === 2;
      } catch {
        return false;
      }
    };
    await waitFor(() => merged(a) && merged(b), "merged keys on both devices");
    await settle(1000);
    for (const c of [a, b]) {
      expect(c.fs.text("old.json")).toBeUndefined();
      expect(names(c, "settings")).toEqual(["settings.json"]);
    }
  });

  it("adopting an uploaded identical note deletes its old file ID on the server", async () => {
    const [a, b] = await renameThenClash("old.md", "settings.md", "same text\n", "same text\n");
    await settle(2500);
    for (const c of [a, b]) {
      expect(c.fs.text("old.md")).toBeUndefined();
      expect(names(c, "settings")).toEqual(["settings.md"]);
      expect(c.engine.conflicts.pendingConflicts()).toEqual([]);
    }
  });

  function holdPush(b: Awaited<ReturnType<typeof cl.pairOf>>[1]) {
    (b.engine as any).pushDiff = async () => {};
    return async () => {
      delete (b.engine as any).pushDiff;
      for (const id of (b.engine as any).state.dirtyIds())
        await (b.engine as any).pushDiff(await (b.engine as any).loadDoc(id));
    };
  }

  it("a note whose twin has not pushed yet is not renamed", async () => {
    const [a, b] = await cl.pairOf();
    const release = holdPush(a);
    await clashBetween(a, b, "same.md", "same text\n", "same text\n");
    await settle(1500);
    expect(names(b, "same")).toEqual(["same.md"]);
    await release();
    await settle(2500);
    for (const c of [a, b]) {
      expect(names(c, "same")).toEqual(["same.md"]);
      expect(c.engine.conflicts.pendingConflicts()).toEqual([]);
    }
  });

  it("gives up waiting for the twin and keeps both files", async () => {
    const a = await cl.client("A");
    const b = await cl.client("B", { collisionWaitMs: 1500 });
    holdPush(a);
    await clashBetween(a, b, "same.md", "same text\n", "same text\n");
    await waitFor(() => names(b, "same").length === 2, "conflict copy on B");
    expect(b.engine.conflicts.pendingConflicts()).toHaveLength(1);
  });
});
