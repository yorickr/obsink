import type { MassDeleteRule } from "../src/settings";
import { describe, expect, it } from "vitest";
import { makeClient, type TestClient, fileId, indexed, settle, waitFor } from "./support/client";
import { useCluster } from "./support/cluster";

const cl = useCluster();

const names = Array.from({ length: 25 }, (_, i) => `mass/n${i}.md`);

async function synced(): Promise<[TestClient, TestClient]> {
  const [a, b] = await cl.pairOf();
  for (const n of names) a.fs.userWrite(n, "body of " + n);
  await waitFor(
    () => names.every((n) => b.fs.text(n) === "body of " + n && indexed(b, n) && indexed(a, n)),
    "files on both",
  );
  await settle(500);
  return [a, b];
}

async function restart(
  c: TestClient,
  confirm: (count: number, total: number, what: string) => Promise<boolean>,
  massDelete?: MassDeleteRule,
): Promise<TestClient> {
  await c.stop();
  const auth = (c.engine as any).o.auth;
  const next = await makeClient(cl.server, c.name, cl.master, {
    fs: c.fs,
    vaultId: c.vaultId,
    auth,
    massDelete,
    confirmMassDelete: confirm,
  });
  cl.track(next);
  return next;
}

describe("mass delete prompt", () => {
  it("does not delete files that come back while the prompt is open", async () => {
    const [a, b] = await synced();
    const before = names.map((n) => fileId(a, n));
    await a.stop();
    for (const n of names) a.fs.files.delete(n);
    await restart(a, async () => {
      for (const n of names) a.fs.userWrite(n, "body of " + n);
      return true;
    });
    await settle(1500);
    expect(before.every((id) => (b.engine as any).files.get(id)?.deleted === false)).toBe(true);
    expect(names.every((n) => b.fs.text(n) === "body of " + n)).toBe(true);
  });

  it("deletes the files on the other device when they stay missing and the prompt is confirmed", async () => {
    const [a, b] = await synced();
    const before = names.map((n) => fileId(a, n));
    await a.stop();
    for (const n of names) a.fs.files.delete(n);
    await restart(a, async () => true);
    await waitFor(() => names.every((n) => !b.fs.files.has(n)), "deletes on B");
    expect(before.every((id) => (b.engine as any).files.get(id)?.deleted === true)).toBe(true);
  });
});
