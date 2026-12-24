import { describe, expect, it } from "vitest";
import { gatedHttp, indexed, settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();
const enc = (s: string) => new TextEncoder().encode(s);

describe("a conflict copy of an attachment on a path that does not sync", () => {
  it("stays on this device", async () => {
    const gate = gatedHttp();
    const a = await cl.client("A");
    const b = await cl.client("B", { http: gate.http });
    a.fs.userWrite(a.vaultSettings.path, '{"allowlist":["p.png"]}');
    await waitFor(() => JSON.stringify(b.vaultSettings.current.allowlist) === '["p.png"]', "the allowlist on B");
    a.fs.userWrite("p.png", enc("v1"));
    await waitFor(() => b.fs.text("p.png") === "v1" && indexed(b, "p.png"), "v1 on B");
    await settle();
    await cl.offline(b);
    gate.down = true;
    b.fs.userWrite("p.png", enc("v3 from B"));
    a.fs.userWrite("p.png", enc("v2 from A"));
    await settle();
    gate.down = false;
    cl.resumeAll(b);
    await waitFor(() => b.fs.text("p.png") === "v2 from A", "v2 on B: " + b.fs.paths().join());
    await settle(1000);
    expect(b.fs.text("p (conflict B).png")).toBe("v3 from B");
    expect(b.engine.recByPath("p (conflict B).png")).toBeUndefined();
  });
});
