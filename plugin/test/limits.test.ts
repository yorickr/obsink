import { describe, expect, it } from "vitest";
import { engineLimits } from "../src/engine";
import { DEFAULT_COMPACT_AFTER } from "../src/protocol-constants";
import { useCluster } from "./support/cluster";
import { waitFor } from "./support/client";

const cl = useCluster();

describe("per-device limits", () => {
  it("gives the engine the set values", () => {
    expect(engineLimits({ compactAfter: 3, pullBatch: 1 })).toEqual({ compactAfter: 3, pullBatch: 1 });
  });

  it("gives the default for a value that is not a whole number of 1 or more", () => {
    const defaults = { compactAfter: DEFAULT_COMPACT_AFTER, pullBatch: 24 };

    for (const bad of [0, -1, 1.5, Number.NaN, "7", undefined])
      expect(engineLimits({ compactAfter: bad, pullBatch: bad })).toEqual(defaults);
  });

  it("syncs three files with a pull batch of 1", async () => {
    const a = await cl.client("A");
    const names = ["one.md", "two.md", "three.md"];

    for (const name of names) a.fs.userWrite(name, name);

    const b = await cl.client("B", { pullBatch: 1 });

    await waitFor(() => names.every((name) => b.fs.text(name) === name), "three notes on B");
  });
});
