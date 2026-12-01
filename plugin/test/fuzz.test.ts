import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import { parse } from "yaml";
import { startServer, makeClient, makeMaster, waitFor, settle, indexed, livePaths, FakeFS, FoldingFS, type TestServer, type TestClient } from "./harness";

let server: TestServer;
let master: Uint8Array;
const clients: TestClient[] = [];

async function group(names: string[], fss: FakeFS[] = []): Promise<TestClient[]> {
  const out: TestClient[] = [];
  for (const [i, n] of names.entries()) out.push(await makeClient(server, n, master, { fs: fss[i] }));
  clients.push(...out);
  await waitFor(() => out.every((c) => c.engine.connected), "all connected");
  return out;
}

async function offline(...cs: TestClient[]): Promise<void> {
  for (const c of cs) c.engine.pause();
  await waitFor(() => cs.every((c) => !c.engine.connected), "offline");
}

function resumeAll(...cs: TestClient[]): void {
  for (const c of cs) c.engine.resume();
}

async function converged(cs: TestClient[], ms = 30000): Promise<void> {
  const same = () => {
    const [first, ...rest] = cs;
    const paths = first.fs.paths();
    return rest.every((c) => c.fs.paths().join("\n") === paths.join("\n") && paths.every((p) => c.fs.text(p) === first.fs.text(p)));
  };
  await waitFor(() => same() && cs.every((c) => c.engine.connected && c.engine.summary().working === 0), "vaults converged", ms);
  await settle(600);
  await waitFor(same, "vaults still equal", 5000);
}

function folded(paths: string[]): string[] {
  return paths.map((p) => p.toLowerCase());
}

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("concurrent edits", () => {
  it.fails("reports no unsynced file after a note is created and deleted while offline", async () => {
    const [a, b] = await group(["A", "B"]);
    a.fs.userWrite("keep.md", "keep");
    await waitFor(() => b.fs.text("keep.md") === "keep" && indexed(b, "keep.md"), "base on B");
    await offline(b);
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
    const [a, b] = await group(["A", "B"]);
    const base = Array.from({ length: 150 }, (_, i) => `alpha beta gamma ${i}`).join("\n") + "\n";
    a.fs.userWrite("big.md", base);
    await waitFor(() => b.fs.text("big.md") === base && indexed(b, "big.md"), "base on B");
    await settle(300);
    await offline(a, b);
    a.fs.userWrite("big.md", base.replaceAll("alpha", "ALPHA"));
    b.fs.userWrite("big.md", base.replaceAll("alpha", "first"));
    await settle(400);
    resumeAll(a, b);
    await converged([a, b]);
    const lines = a.fs.text("big.md")!.split("\n").filter(Boolean);
    expect(lines.length).toBe(150);
    expect(lines.every((l) => l.includes("ALPHA") && l.includes("first") && l.endsWith(" beta gamma " + l.split(" ").pop()))).toBe(true);
    expect(a.fs.text("big.md")!.length).toBeGreaterThan(base.length);
  });

  it("replaces the middle section whole above DIFF_LIMIT, so both rewrites stay", async () => {
    const [a, b] = await group(["A", "B"]);
    const base = Array.from({ length: 9000 }, (_, i) => `line ${i} of a very long note`).join("\n") + "\n";
    expect(base.length * 2).toBeGreaterThan(400_000);
    a.fs.userWrite("huge.md", base);
    await waitFor(() => b.fs.text("huge.md") === base && indexed(b, "huge.md"), "base on B", 30000);
    await settle(300);
    await offline(a, b);
    const left = base.replaceAll("line", "LINE");
    const right = base.replaceAll("line", "> line");
    a.fs.userWrite("huge.md", left);
    b.fs.userWrite("huge.md", right);
    await settle(1000);
    resumeAll(a, b);
    await converged([a, b], 60000);
    const merged = a.fs.text("huge.md")!;
    expect(merged.length).toBeGreaterThan(base.length * 1.9);
    expect(merged.includes("LINE 0")).toBe(true);
    expect(merged.includes("> line 0")).toBe(true);
  }, 120000);

  it("keeps all 100 notes when two offline devices create 50 notes with the same paths", async () => {
    const [a, b] = await group(["A", "B"]);
    await offline(a, b);
    for (let i = 0; i < 50; i++) {
      a.fs.userWrite(`same/n${i}.md`, `from A ${i}`);
      b.fs.userWrite(`same/n${i}.md`, `from B ${i}`);
    }
    await settle(1500);
    a.engine.resume();
    await waitFor(() => livePaths(a).length === 50 && [...a.engine.files.values()].every((r) => r.rev > 0), "A indexed", 30000);
    b.engine.resume();
    await waitFor(() => a.fs.paths().length === 100 && b.fs.paths().length === 100, "100 notes on both", 60000);
    await converged([a, b], 60000);
    const texts = a.fs.paths().map((p) => a.fs.text(p)!);
    for (let i = 0; i < 50; i++) {
      expect(texts).toContain(`from A ${i}`);
      expect(texts).toContain(`from B ${i}`);
    }
    expect(new Set(folded(a.fs.paths())).size).toBe(100);
    expect(a.fs.paths().filter((p) => p.includes("(conflict B)")).length).toBe(50);
  }, 150000);

  it("applies the disk text of a fresh device over the remote text of a same-path note", async () => {
    const fb = new FakeFS();
    const [a] = await group(["A"]);
    a.fs.userWrite("fresh.md", "from A");
    await waitFor(() => indexed(a, "fresh.md"), "A indexed");
    fb.userWrite("fresh.md", "from B");
    const b = await makeClient(server, "B", master, { fs: fb });
    clients.push(b);
    await converged([a, b]);
    expect(a.fs.paths()).toEqual(["fresh.md"]);
    expect(a.fs.text("fresh.md")).toBe("from B");
  });

  it.fails("converges after a swap on one device and a chained rename on the other, in 20 rounds", async () => {
    const [a, b] = await group(["A", "B"]);
    const want: string[] = [];
    for (let i = 0; i < 20; i++) {
      a.fs.userWrite(`x${i}.md`, `X${i}`);
      a.fs.userWrite(`y${i}.md`, `Y${i}`);
      want.push(`X${i}`, `Y${i}`);
      await waitFor(() => b.fs.text(`x${i}.md`) === `X${i}` && b.fs.text(`y${i}.md`) === `Y${i}` && indexed(b, `x${i}.md`) && indexed(b, `y${i}.md`), "base on B");
      await settle(300);
      await offline(a, b);
      a.fs.userRename(`x${i}.md`, `t${i}.md`);
      await settle(100);
      a.fs.userRename(`y${i}.md`, `x${i}.md`);
      await settle(100);
      a.fs.userRename(`t${i}.md`, `y${i}.md`);
      b.fs.userRename(`y${i}.md`, `z${i}.md`);
      await settle(100);
      b.fs.userRename(`x${i}.md`, `y${i}.md`);
      await settle(400);
      resumeAll(a, b);
      await converged([a, b], 8000);
      expect(a.fs.paths().map((p) => a.fs.text(p)).sort()).toEqual([...want].sort());
      expect(new Set(folded(a.fs.paths())).size).toBe(a.fs.paths().length);
    }
  }, 240000);

  it("syncs the rename of a folder with 1000 files", async () => {
    const fa = new FakeFS();
    for (let i = 0; i < 1000; i++) fa.userWrite(`dir/f${i}.md`, `note ${i}`);
    const a = await makeClient(server, "A", master, { fs: fa });
    const b = await makeClient(server, "B", master);
    clients.push(a, b);
    await waitFor(() => b.fs.paths().length === 1000 && livePaths(b).length === 1000 && [...b.engine.files.values()].every((r) => r.rev > 0), "1000 notes on B", 90000);
    await settle(500);
    for (let i = 0; i < 1000; i++) a.fs.userRename(`dir/f${i}.md`, `dir2/f${i}.md`);
    await waitFor(() => b.fs.paths().length === 1000 && b.fs.paths().every((p) => p.startsWith("dir2/")), "renamed on B", 90000);
    expect(b.fs.text("dir2/f999.md")).toBe("note 999");
    expect(a.fs.paths().every((p) => p.startsWith("dir2/"))).toBe(true);
  }, 240000);

  it("syncs only one of two names that fold to one on a case-sensitive device and keeps both on its disk", async () => {
    const fa = new FakeFS();
    fa.userWrite("Dup.md", "upper");
    fa.userWrite("dup.md", "lower");
    const a = await makeClient(server, "A", master, { fs: fa });
    const b = await makeClient(server, "B", master, { fs: new FoldingFS() });
    clients.push(a, b);
    await waitFor(() => b.fs.paths().length === 1, "one note on B", 20000);
    await settle(1500);
    expect(b.fs.paths()).toEqual(["Dup.md"]);
    expect(b.fs.text("Dup.md")).toBe("upper");
    expect(a.fs.paths()).toEqual(["Dup.md", "dup.md"]);
    expect(a.fs.text("dup.md")).toBe("lower");
    expect(livePaths(a)).toEqual(["Dup.md"]);
  });

  it("applies a case-only rename on a case-sensitive and on a case-insensitive device", async () => {
    const [a, b] = await group(["A", "B"], [new FakeFS(), new FoldingFS()]);
    a.fs.userWrite("Note.md", "content");
    await waitFor(() => b.fs.text("Note.md") === "content" && indexed(b, "Note.md"), "base on B");
    await settle(300);
    a.fs.userRename("Note.md", "note.md");
    await waitFor(() => b.fs.paths().join() === "note.md" && a.fs.paths().join() === "note.md", "case-only rename from A on B");
    await settle(300);
    b.fs.userRename("note.md", "NOTE.md");
    await waitFor(() => a.fs.paths().join() === "NOTE.md" && b.fs.paths().join() === "NOTE.md", "case-only rename from B on A");
    expect(a.fs.text("NOTE.md")).toBe("content");
    expect(livePaths(a)).toEqual(["NOTE.md"]);
  });

  it("keeps one of the two arrays when both devices change the same tags list", async () => {
    const [a, b] = await group(["A", "B"]);
    const doc = (tags: string) => `---\ntags: [${tags}]\n---\nbody\n`;
    a.fs.userWrite("fm.md", doc("a"));
    await waitFor(() => !!b.fs.text("fm.md") && indexed(b, "fm.md"), "base on B");
    const wins = { A: 0, B: 0 };
    let current = "a";
    for (let round = 0; round < 8; round++) {
      await settle(300);
      await offline(a, b);
      a.fs.userWrite("fm.md", doc(`${current}, ax${round}`));
      b.fs.userWrite("fm.md", doc(`${current}, bx${round}`));
      await settle(400);
      resumeAll(a, b);
      const tagsOf = (c: TestClient): string => {
        try {
          return JSON.stringify(parse(c.fs.text("fm.md")!.split("---")[1]).tags);
        } catch {
          return "";
        }
      };
      await waitFor(() => tagsOf(a) !== "" && tagsOf(a) === tagsOf(b) && [a, b].every((c) => c.engine.connected && c.engine.summary().working === 0), `tags equal in round ${round}`, 15000);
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
  }, 180000);
});

type Op =
  | { k: "create"; d: number; p: string }
  | { k: "edit"; d: number; p: string }
  | { k: "rename"; d: number; p: string; q: string }
  | { k: "delete"; d: number; p: string };

const POOL = ["a.md", "b.md", "c.md", "dir/d.md", "dir/e.md", "A.md", "Dir/D.md"];

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ k: fc.constant("create" as const), d: fc.nat(2), p: fc.constantFrom(...POOL) }),
  fc.record({ k: fc.constant("edit" as const), d: fc.nat(2), p: fc.constantFrom(...POOL) }),
  fc.record({ k: fc.constant("rename" as const), d: fc.nat(2), p: fc.constantFrom(...POOL), q: fc.constantFrom(...POOL) }),
  fc.record({ k: fc.constant("delete" as const), d: fc.nat(2), p: fc.constantFrom(...POOL) }),
);

const FUZZ_SEED = 20260203;

describe("random operation lists", () => {
  it(
    `keeps every vault equal, paths unique, and loses a file only by delete (seed ${FUZZ_SEED})`,
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10 }), async (ops) => {
          server.stop();
          for (const c of clients.splice(0)) await c.stop().catch(() => {});
          server = await startServer();
          const cs = await group(["A", "B", "C"]);
          const base = ["base1.md", "base2.md", "dir/base3.md"];
          let n = 0;
          const created = new Set<string>();
          const deleted = new Set<string>();
          const model = cs.map(() => new Map<string, string>());
          for (const p of base) {
            const tag = `T${n++}`;
            created.add(tag);
            cs[0].fs.userWrite(p, `${tag}\n`);
          }
          await waitFor(() => cs.every((c) => base.every((p) => c.fs.text(p)?.startsWith("T") && indexed(c, p))), "base everywhere", 15000);
          await settle(300);
          for (const [i, c] of cs.entries()) for (const p of base) model[i].set(p.toLowerCase(), cs[0].fs.text(p)!.trim());
          await offline(...cs);
          for (const op of ops) {
            const fs = cs[op.d].fs;
            const m = model[op.d];
            const real = [...fs.files.keys()].find((x) => x === op.p);
            const key = op.p.toLowerCase();
            const taken = (p: string) => [...fs.files.keys()].some((x) => x === p);
            const byKey = (p: string) => [...fs.files.keys()].find((x) => x.toLowerCase() === p.toLowerCase());
            if (op.k === "create") {
              if (taken(op.p) || byKey(op.p)) continue;
              const tag = `T${n++}`;
              created.add(tag);
              fs.userWrite(op.p, `${tag}\n`);
              m.set(key, tag);
            } else if (op.k === "edit") {
              if (!real) continue;
              fs.userWrite(op.p, fs.text(op.p)! + `edit ${n++}\n`);
            } else if (op.k === "rename") {
              if (!real || byKey(op.q) || op.p === op.q) continue;
              fs.userRename(op.p, op.q);
              m.set(op.q.toLowerCase(), m.get(key)!);
              m.delete(key);
            } else {
              if (!real) continue;
              const tag = m.get(key);
              if (tag) deleted.add(tag);
              m.delete(key);
              fs.userRemove(op.p);
            }
            await settle(60);
          }
          await settle(400);
          resumeAll(...cs);
          await converged(cs, 40000);
          const paths = cs[0].fs.paths();
          expect(new Set(folded(paths)).size).toBe(paths.length);
          const text = paths.map((p) => cs[0].fs.text(p)).join("\n");
          for (const tag of created) if (!deleted.has(tag)) expect(text, `tag ${tag} lost`).toContain(tag + "\n");
        }),
        { seed: FUZZ_SEED, numRuns: 20, verbose: 1 },
      );
    },
    600000,
  );
});
