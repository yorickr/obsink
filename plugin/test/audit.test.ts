import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer, makeClient, makeMaster, waitFor, settle, sql, type TestServer, type TestClient } from "./harness";

let server: TestServer;
let master: Uint8Array;
const clients: TestClient[] = [];

async function pairOf(): Promise<[TestClient, TestClient]> {
  const a = await makeClient(server, "A", master);
  const b = await makeClient(server, "B", master);
  clients.push(a, b);
  await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
  return [a, b];
}

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("shared audit log", () => {
  it("shows the same conflict on both devices and names the other device", async () => {
    const [a, b] = await pairOf();
    a.engine.pause();
    b.engine.pause();
    await settle(200);
    a.fs.userWrite("same.md", "from A");
    b.fs.userWrite("same.md", "from B");
    await settle(300);
    a.engine.resume();
    await waitFor(() => [...a.engine.files.values()].some((r) => r.path === "same.md" && r.rev > 0), "A indexed");
    b.engine.resume();
    await waitFor(() => [...b.fs.files.keys()].filter((p) => p.startsWith("same")).length === 2, "both versions kept");
    let onA: Awaited<ReturnType<typeof a.engine.auditLog>> = [];
    await waitFor(async () => {
      onA = await a.engine.auditLog();
      return onA.some((e) => e.kind === "conflict");
    }, "conflict in the audit log");
    const onB = await b.engine.auditLog();
    const pick = (l: typeof onA) => l.filter((e) => e.kind === "conflict").map((e) => ({ device: e.deviceName, path: e.path, other: e.otherDevice, message: e.message }));
    expect(pick(onA)).toEqual(pick(onB));
    const [c] = pick(onA);
    expect(c.device).toBe("B");
    expect(c.other).toBe("A");
    expect(c.path).toMatch(/^same \(conflict B\)/);
    expect(onA.some((e) => e.kind === "push" && e.deviceName === "A")).toBe(true);
    expect(onA.some((e) => e.kind === "connect" && e.deviceName === "B")).toBe(true);
  });

  it("records a local rename and a local delete with the device that did it", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("one.md", "x");
    await waitFor(() => b.fs.text("one.md") === "x", "note on B");
    a.fs.userRename("one.md", "two.md");
    await waitFor(() => b.fs.text("two.md") === "x", "rename on B");
    a.fs.userRemove("two.md");
    await waitFor(() => !b.fs.files.has("two.md"), "delete on B");
    await waitFor(async () => (await b.engine.auditLog()).some((e) => e.kind === "delete"), "delete in the log");
    const log = await b.engine.auditLog();
    const rename = log.find((e) => e.kind === "rename")!;
    expect(rename.deviceName).toBe("A");
    expect(rename.path).toBe("two.md");
    expect(rename.message).toBe("from one.md");
    expect(log.filter((e) => e.kind === "delete").every((e) => e.deviceName === "A")).toBe(true);
    expect(log.filter((e) => e.kind === "rename" || e.kind === "delete").some((e) => e.deviceName === "B")).toBe(false);
  });

  it("queues events while offline and sends them after reconnect", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("q.md", "x");
    await waitFor(() => b.fs.text("q.md") === "x", "note on B");
    a.engine.pause();
    await waitFor(() => !a.engine.connected, "A offline");
    a.fs.userRename("q.md", "q2.md");
    await settle(300);
    a.engine.resume();
    await waitFor(async () => (await b.engine.auditLog()).some((e) => e.kind === "rename" && e.path === "q2.md"), "rename in the log");
  });

  it("keeps paths and messages out of the database", async () => {
    const [a, b] = await pairOf();
    a.engine.pause();
    b.engine.pause();
    await settle(200);
    a.fs.userWrite("Secret Folder/needle-title.md", "needle-body");
    b.fs.userWrite("Secret Folder/needle-title.md", "other-body");
    await settle(300);
    a.engine.resume();
    await waitFor(() => [...a.engine.files.values()].some((r) => r.rev > 0), "A indexed");
    b.engine.resume();
    await waitFor(async () => (await a.engine.auditLog()).some((e) => e.kind === "conflict"), "conflict logged");
    expect(Number(sql(server, "SELECT COUNT(*) FROM audit WHERE payload IS NOT NULL"))).toBeGreaterThan(0);
    const { execFileSync } = await import("node:child_process");
    const dump = execFileSync("sqlite3", [`${server.dir}/sync.db`, ".dump"], { maxBuffer: 1 << 26 }).toString();
    for (const word of ["needle", "Secret", "conflict B", "renamed from"]) expect(dump).not.toContain(word);
    const entry = (await a.engine.auditLog()).find((e) => e.kind === "conflict")!;
    expect(entry.path).toContain("needle-title");
  });
});
