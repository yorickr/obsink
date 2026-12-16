import { describe, expect, it } from "vitest";
import { localDeletions, openAudit, sealAudit, type AuditEntry } from "../src/audit";
import { SodiumCodec } from "../src/crypto";
import { sql } from "./support/server";
import { waitFor, settle } from "./support/client";
import { useCluster, conflictBetween } from "./support/cluster";

const cl = useCluster();

describe("shared audit log", () => {
  it("clips a field by whole characters", async () => {
    const codec = await SodiumCodec.create(new Uint8Array(32));
    const payload = sealAudit(codec, { message: "\u{1F600}".repeat(401) }, undefined);
    const [entry] = openAudit(codec, [{ id: 1, time: 1, device: "d", kind: "error", payload }], []);

    expect(entry.message).toBe("\u{1F600}".repeat(400));
  });

  it("lists the newest local delete of each file", () => {
    const entry = (id: number, doc: string, extra: Partial<AuditEntry>): AuditEntry => ({
      id,
      time: id,
      device: "d",
      deviceName: "D",
      kind: "delete",
      doc,
      ...extra,
    });
    const deletions = localDeletions([
      entry(3, "a", { origin: "local" }),
      entry(2, "b", { message: "old copy of x.md" }),
      entry(1, "a", { origin: "local" }),
    ]);

    expect([...deletions.keys()]).toEqual(["a"]);
    expect(deletions.get("a")!.id).toBe(3);
  });

  it("shows the same conflict on both devices and names the other device when the path clashed", async () => {
    const [a, b] = await cl.pairOf();
    await conflictBetween(a, b, "same.md");
    let onA: Awaited<ReturnType<typeof a.engine.auditLog>> = [];
    await waitFor(async () => {
      onA = await a.engine.auditLog();
      return onA.some((e) => e.kind === "conflict");
    }, "conflict in the audit log");
    const onB = await b.engine.auditLog();
    const pick = (l: typeof onA) =>
      l
        .filter((e) => e.kind === "conflict")
        .map((e) => ({ device: e.deviceName, path: e.path, other: e.otherDevice, message: e.message }));
    expect(pick(onA)).toEqual(pick(onB));
    const [c] = pick(onA);
    expect(c.device).toBe("B");
    if (c.message?.startsWith("same path as another file")) expect(c.other).toBe("A");
    expect(c.path).toMatch(/^same \(conflict B\)/);
    expect(onA.some((e) => e.kind === "push" && e.deviceName === "A")).toBe(true);
    expect(onA.some((e) => e.kind === "connect" && e.deviceName === "B")).toBe(true);
  });

  it("records a local rename and a local delete with the device that did it", async () => {
    const [a, b] = await cl.pairOf();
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
    expect(log.find((e) => e.kind === "delete")!.origin).toBe("local");
    expect(log.filter((e) => e.kind === "delete").every((e) => e.deviceName === "A")).toBe(true);
    expect(log.filter((e) => e.kind === "rename" || e.kind === "delete").some((e) => e.deviceName === "B")).toBe(false);
  });

  it("queues events while offline and sends them after reconnect", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("q.md", "x");
    await waitFor(() => b.fs.text("q.md") === "x", "note on B");
    a.engine.pause();
    await waitFor(() => !a.engine.connected, "A offline");
    a.fs.userRename("q.md", "q2.md");
    await settle(300);
    a.engine.resume();
    await waitFor(
      async () => (await b.engine.auditLog()).some((e) => e.kind === "rename" && e.path === "q2.md"),
      "rename in the log",
    );
  });

  it("keeps paths and messages out of the database", async () => {
    const [a, b] = await cl.pairOf();
    a.engine.pause();
    b.engine.pause();
    await settle(200);
    a.fs.userWrite("Secret Folder/needle-title.md", "needle-body");
    b.fs.userWrite("Secret Folder/needle-title.md", "other-body");
    await settle(300);
    a.engine.resume();
    await waitFor(() => a.engine.files.values().some((r) => r.rev > 0), "A indexed");
    b.engine.resume();
    await waitFor(async () => (await a.engine.auditLog()).some((e) => e.kind === "conflict"), "conflict logged");
    expect(Number(sql(cl.server, "SELECT COUNT(*) FROM audit WHERE payload IS NOT NULL"))).toBeGreaterThan(0);
    const { execFileSync } = await import("node:child_process");
    const dump = execFileSync("sqlite3", [`${cl.server.dir}/sync.db`, ".dump"], { maxBuffer: 1 << 26 }).toString();
    for (const word of ["needle", "Secret", "conflict B", "renamed from"]) expect(dump).not.toContain(word);
    const entry = (await a.engine.auditLog()).find((e) => e.kind === "conflict")!;
    expect(entry.path).toContain("needle-title");
  });
});
