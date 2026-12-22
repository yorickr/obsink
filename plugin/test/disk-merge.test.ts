import { describe, expect, it } from "vitest";
import { isDeepStrictEqual as isEqual } from "node:util";
import { settle, sleep, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

describe("a disk edit before a remote change is written", () => {
  it("keeps both changes", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "one\ntwo\nthree\n");
    await waitFor(() => b.fs.text("n.md") === "one\ntwo\nthree\n");
    await settle();
    const engine = b.engine as any;
    const real = engine.scheduleReconcile.bind(engine);
    engine.scheduleReconcile = () => {};
    a.fs.userWrite("n.md", "one REMOTE\ntwo\nthree\n");
    await sleep(800);
    engine.scheduleReconcile = real;
    b.fs.userWrite("n.md", "one\ntwo\nthree LOCAL\n");
    for (const c of [a, b])
      await waitFor(
        () => c.fs.text("n.md") === "one REMOTE\ntwo\nthree LOCAL\n",
        "both edits: " + JSON.stringify(c.fs.text("n.md")),
      );
  });
});

function parsed(c: { fs: { text(p: string): string | undefined } }, p: string): unknown {
  const text = c.fs.text(p);
  return text === undefined ? undefined : JSON.parse(text);
}

describe("a disk edit of a data file before a remote change is written", () => {
  it("keeps the remote key change and the disk edit of another key", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("d.json", '{\n  "a": 1\n}\n');
    await waitFor(() => isEqual(parsed(b, "d.json"), { a: 1 }), "first json on B");
    await settle();
    const engine = b.engine as any;
    const real = engine.scheduleReconcile.bind(engine);
    engine.scheduleReconcile = () => {};
    a.fs.userWrite("d.json", '{\n  "a": 5,\n  "b": 2\n}\n');
    await sleep(800);
    engine.scheduleReconcile = real;
    b.fs.userWrite("d.json", '{\n  "a": 1,\n  "c": 3\n}\n');
    const want = { a: 5, b: 2, c: 3 };
    for (const c of [a, b]) await waitFor(() => isEqual(parsed(c, "d.json"), want), "json merge");
  });
});

describe("a data file that changes while the remote change is written", () => {
  it("is merged by key, so that the disk edit of a key wins", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("d.json", '{\n  "a": 1,\n  "z": 0\n}\n');
    await waitFor(() => isEqual(parsed(b, "d.json"), { a: 1, z: 0 }), "first json on B");
    await settle();
    b.fs.beforeWrite = (path) => b.fs.userWrite(path, '{\n  "b": 9,\n  "a": 1,\n  "z": 0\n}\n');
    a.fs.userWrite("d.json", '{\n  "a": 1,\n  "z": 0,\n  "b": 2\n}\n');
    const want = { a: 1, b: 9, z: 0 };
    for (const c of [a, b])
      await waitFor(() => isEqual(parsed(c, "d.json"), want), "key merge: " + c.fs.text("d.json"));
  });
});
