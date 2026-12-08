import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { waitFor, settle, indexed } from "./support/client";
import { useCluster } from "./support/cluster";
import { converged, folded } from "./support/converge";

const cl = useCluster();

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
          await cl.reset();
          const cs = await cl.group(["A", "B", "C"]);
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
          await cl.offline(...cs);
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
          cl.resumeAll(...cs);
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
