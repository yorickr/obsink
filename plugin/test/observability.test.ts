import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer, makeClient, makeMaster, waitFor, settle, type TestServer, type TestClient } from "./harness";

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

const kinds = (c: TestClient, path?: string) => c.engine.activity().filter((e) => !path || e.path === path).map((e) => e.kind);

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("activity log", () => {
  it("records push and pull events on both engines", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("log.md", "from A");
    await waitFor(() => b.fs.text("log.md") === "from A", "note on B");
    b.fs.userWrite("log.md", "from A and B");
    await waitFor(() => a.fs.text("log.md") === "from A and B", "edit on A");
    for (const c of [a, b]) {
      await waitFor(() => kinds(c, "log.md").includes("push") && kinds(c, "log.md").includes("pull"), `push and pull on ${c.name}`);
    }
    const e = a.engine.activity().find((x) => x.kind === "push")!;
    expect(e.path).toBe("log.md");
    expect(e.size).toBeGreaterThan(0);
    expect(e.seq).toBeGreaterThan(0);
    expect(kinds(a)).toContain("connect");
  });

  it("lists newest first and records create, rename and delete", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("one.md", "x");
    await waitFor(() => b.fs.text("one.md") === "x", "note on B");
    a.fs.userRename("one.md", "two.md");
    await waitFor(() => b.fs.text("two.md") === "x", "rename on B");
    a.fs.userRemove("two.md");
    await waitFor(() => !b.fs.files.has("two.md"), "delete on B");
    await waitFor(() => kinds(b).includes("delete"), "delete event on B");
    for (const c of [a, b]) expect(["create", "rename", "delete"].every((k) => kinds(c).includes(k as any))).toBe(true);
    const times = a.engine.activity().map((e) => e.time);
    expect([...times].sort((x, y) => y - x)).toEqual(times);
  });

  it("records a snapshot event after compactNow", async () => {
    const a = await makeClient(server, "A", master, { compactAfter: 3 });
    clients.push(a);
    await waitFor(() => a.engine.connected, "connected");
    a.fs.userWrite("snap.md", "one");
    await waitFor(() => [...a.engine.files.values()].some((r) => r.path === "snap.md" && r.rev > 0), "indexed");
    await settle(300);
    await a.engine.compactNow("snap.md");
    expect(kinds(a, "snap.md")).toContain("snapshot");
  });

  it("records a restore event after restoreVersion", async () => {
    const a = await makeClient(server, "A", master, { compactAfter: 3 });
    clients.push(a);
    await waitFor(() => a.engine.connected, "connected");
    a.fs.userWrite("res.md", "version one");
    await waitFor(() => [...a.engine.files.values()].some((r) => r.path === "res.md" && r.rev > 0), "indexed");
    await settle(300);
    await a.engine.compactNow("res.md");
    a.fs.userWrite("res.md", "version two");
    let versions: { upto: number }[] = [];
    await waitFor(async () => {
      await settle(100);
      await a.engine.compactNow("res.md");
      versions = await a.engine.listVersions("res.md");
      return versions.length >= 2;
    }, "two versions");
    expect(await a.engine.currentText("res.md")).toBe("version two");
    await a.engine.restoreVersion("res.md", versions[0].upto);
    expect(kinds(a, "res.md")).toContain("restore");
    expect(await a.engine.currentText("res.md")).toBe("version one");
  });

  it("never holds more than 500 events", async () => {
    const [a, b] = await pairOf();
    const seen: number[] = [];
    (a.engine as any).o.onActivity = () => seen.push(a.engine.activity().length);
    for (let i = 0; i < 300; i++) a.fs.userWrite(`bulk/${i}.md`, `note ${i}`);
    await waitFor(() => b.fs.files.size >= 300, "all notes on B", 60000);
    await settle(300);
    expect(a.engine.activity().length).toBe(500);
    expect(Math.max(...seen)).toBe(500);
  });
});

describe("per-file info", () => {
  it("shows unpushed edits while offline and synced after reconnect", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("info.md", "base");
    await waitFor(() => b.fs.text("info.md") === "base", "note on B");
    await waitFor(async () => (await a.engine.fileInfo("info.md"))?.state === "synced", "synced on A");
    a.engine.pause();
    await waitFor(() => !a.engine.connected, "A offline");
    a.fs.userWrite("info.md", "base plus offline edit");
    await waitFor(async () => (await a.engine.fileInfo("info.md"))?.state === "unpushed edits", "unpushed edits");
    expect(a.engine.summary().unsynced).toBe(1);
    const offline = (await a.engine.fileInfo("info.md"))!;
    expect(offline.type).toBe("note");
    expect(offline.versionsError).not.toBeNull();
    a.engine.resume();
    await waitFor(async () => (await a.engine.fileInfo("info.md"))?.state === "synced", "synced again");
    await waitFor(() => b.fs.text("info.md") === "base plus offline edit", "edit on B");
    const info = (await a.engine.fileInfo("info.md"))!;
    expect(info.cursor).toBeGreaterThan(0);
    expect(info.versionsError).toBeNull();
    expect(info.events.length).toBeGreaterThan(0);
    expect(info.events.every((e) => e.path === "info.md")).toBe(true);
    expect(a.engine.summary().unsynced).toBe(0);
    expect(await a.engine.fileInfo("missing.md")).toBeNull();
  });
});
