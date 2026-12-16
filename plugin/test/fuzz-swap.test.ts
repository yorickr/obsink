import { describe, expect, it } from "vitest";
import { waitFor, settle, indexed } from "./support/client";
import { useCluster } from "./support/cluster";
import { converged, folded } from "./support/converge";

const cl = useCluster();

describe("concurrent edits", () => {
  it("converges after a swap on one device and a chained rename on the other, in 20 rounds", async () => {
    const [a, b] = await cl.group(["A", "B"]);
    const want: string[] = [];
    for (let i = 0; i < 20; i++) {
      a.fs.userWrite(`x${i}.md`, `X${i}`);
      a.fs.userWrite(`y${i}.md`, `Y${i}`);
      want.push(`X${i}`, `Y${i}`);
      await waitFor(
        () =>
          b.fs.text(`x${i}.md`) === `X${i}` &&
          b.fs.text(`y${i}.md`) === `Y${i}` &&
          indexed(b, `x${i}.md`) &&
          indexed(b, `y${i}.md`),
        "base on B",
      );
      await settle(300);
      await cl.offline(a, b);
      a.fs.userRename(`x${i}.md`, `t${i}.md`);
      await settle(100);
      a.fs.userRename(`y${i}.md`, `x${i}.md`);
      await settle(100);
      a.fs.userRename(`t${i}.md`, `y${i}.md`);
      b.fs.userRename(`y${i}.md`, `z${i}.md`);
      await settle(100);
      b.fs.userRename(`x${i}.md`, `y${i}.md`);
      await settle(400);
      cl.resumeAll(a, b);
      await converged([a, b]);
      expect(
        a.fs
          .paths()
          .map((p) => a.fs.text(p))
          .sort(),
      ).toEqual([...want].sort());
      expect(new Set(folded(a.fs.paths())).size).toBe(a.fs.paths().length);
    }
  });
});
