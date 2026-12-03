import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  startServer,
  restartServer,
  backupData,
  restoreData,
  makeClient,
  makeMaster,
  waitFor,
  settle,
  indexed,
  fileId,
  rawClient,
  sql,
  FakeFS,
  type TestServer,
  type TestClient,
} from "./harness";
import { KV } from "../src/store";
import { fastHash } from "../src/util";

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

async function offline(c: TestClient): Promise<void> {
  c.engine.pause();
  await waitFor(() => !c.engine.connected, c.name + " offline");
}

async function restartAs(a: TestClient, fs: FakeFS): Promise<TestClient> {
  await a.stop();
  const auth = (a.engine as any).o.auth;
  const next = await makeClient(server, a.name, master, { fs, vaultId: a.vaultId, auth });
  clients.push(next);
  return next;
}

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("server restored from an old backup", () => {
  it("resets the docs through seq < cur and pulls the whole index again, so client-only files stay client-only", async () => {
    const [a, b] = await pairOf();
    await a.stop();
    await b.stop();
    server = await restartServer(server);
    const backup = backupData(server);

    const a2 = await makeClient(server, "A", master, { fs: a.fs, vaultId: a.vaultId, auth: (a.engine as any).o.auth });
    const b2 = await makeClient(server, "B", master, { fs: b.fs, vaultId: b.vaultId, auth: (b.engine as any).o.auth });
    clients.push(a2, b2);
    await waitFor(() => a2.engine.connected && b2.engine.connected, "both connected");
    a2.fs.userWrite("only-old.md", "written before the data loss");
    await waitFor(() => b2.fs.text("only-old.md") === "written before the data loss" && indexed(a2, "only-old.md"), "synced before the loss");
    const id = fileId(a2, "only-old.md");
    await settle(300);
    expect(sql(server, "select count(*) from files")).toBe("1");
    const revBefore = (a2.engine as any).indexRev;
    expect(revBefore).toBe(1);

    await a2.stop();
    await b2.stop();
    await server.halt();
    restoreData(server, backup);
    server = await startServer(server.env, { dir: server.dir, port: server.port });
    expect(sql(server, "select count(*) from files")).toBe("0");

    const a3 = await makeClient(server, "A", master, { fs: a2.fs, vaultId: a2.vaultId, auth: (a2.engine as any).o.auth });
    clients.push(a3);
    await waitFor(() => a3.engine.connected, "A connected after restore");
    await settle(800);
    expect((a3.engine as any).cursors.get(id)).toBe(0);
    expect((a3.engine as any).dirty.has(id)).toBe(true);
    expect(sql(server, "select count(*) from files")).toBe("0");
    expect(sql(server, "select count(*) from updates")).toBe("0");
    expect(a3.fs.text("only-old.md")).toBe("written before the data loss");

    const b3 = await makeClient(server, "B", master, { fs: b2.fs, vaultId: b2.vaultId, auth: (b2.engine as any).o.auth });
    clients.push(b3);
    await waitFor(() => b3.engine.connected, "B connected after restore");
    await settle(500);
    expect((b3.engine as any).indexRev).toBe(0);
    await b3.stop();

    a3.fs.userWrite("after-loss.md", "created after the restore");
    await waitFor(() => indexed(a3, "after-loss.md"), "new file indexed");
    expect(sql(server, "select rev from files")).toBe("1");

    const b4 = await makeClient(server, "B", master, { fs: b3.fs, vaultId: b3.vaultId, auth: (b3.engine as any).o.auth });
    clients.push(b4);
    await waitFor(() => b4.fs.text("after-loss.md") === "created after the restore", "B pulls the entry written after the restore");

    const c = await makeClient(server, "C", master);
    clients.push(c);
    await waitFor(() => c.fs.text("after-loss.md") === "created after the restore", "fresh device gets the new file");
    await settle(500);
    expect(c.fs.files.has("only-old.md")).toBe(false);
  });
});

describe("undecryptable update on the server", () => {
  it("is skipped by applyRemote, passed over by the cursor, left out of the snapshot, and deleted by compaction", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("bad.md", "good text");
    await waitFor(() => b.fs.text("bad.md") === "good text" && indexed(a, "bad.md"), "base on B");
    const id = fileId(a, "bad.md");
    await settle(300);

    const raw = await rawClient(server, (a.engine as any).o.auth);
    const garbage = new Uint8Array(64).map((_, i) => (i * 37) % 256);
    const r = await raw.push(id, garbage);
    expect(r.t).toBe("ack");
    expect(r.seq).toBe(2);
    raw.close();
    await settle(500);
    expect((b.engine as any).cursors.get(id)).toBe(1);
    expect(b.fs.text("bad.md")).toBe("good text");

    a.fs.userWrite("bad.md", "good text plus more");
    await waitFor(() => b.fs.text("bad.md") === "good text plus more", "later edit arrives");

    await offline(b);
    b.engine.resume();
    await waitFor(() => b.engine.connected, "B reconnected");
    const server_seq = Number(sql(server, `select seq from docseq where doc_id = '${id}'`));
    await waitFor(() => (b.engine as any).cursors.get(id) === server_seq, "cursor moved past the bad update");
    expect(b.fs.text("bad.md")).toBe("good text plus more");

    expect(await a.engine.compactNow("bad.md")).toBe(true);
    const versions = await a.engine.listVersions("bad.md");
    expect(versions.length).toBe(1);
    expect(await a.engine.versionText("bad.md", versions[0].upto)).toBe("good text plus more");
    expect(sql(server, `select count(*) from updates where doc_id = '${id}' and seq <= ${versions[0].upto}`)).toBe("0");

    const c = await makeClient(server, "C", master);
    clients.push(c);
    await waitFor(() => c.fs.text("bad.md") === "good text plus more", "new device converges");
  });
});

describe("local client state", () => {
  it("does not write an empty file over a note when only the per-doc IndexedDB databases are gone", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("idb.md", "important content");
    await waitFor(() => b.fs.text("idb.md") === "important content" && indexed(b, "idb.md"), "base on B");
    const id = fileId(b, "idb.md");
    await settle(400);
    await b.stop();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(`${b.vaultId}:doc:${id}`);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    const b2 = await restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    await settle(500);
    a.fs.userWrite("idb.md", "important content, edited on A");
    await settle(1500);
    expect(b2.fs.text("idb.md")).not.toBe("");
    expect(b2.fs.text("idb.md")).toBe("important content, edited on A");
  });

  it("keeps the disk and the stored hash in agreement when the process dies after the write", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("after.md", "one");
    await waitFor(() => b.fs.text("after.md") === "one" && indexed(b, "after.md"), "base on B");
    const id = fileId(b, "after.md");
    await settle(400);
    const realWrite = b.fs.write.bind(b.fs);
    b.fs.write = async (p: string, c: string) => {
      await realWrite(p, c);
      throw new Error("killed after write");
    };
    a.fs.userWrite("after.md", "one two");
    await waitFor(() => b.fs.text("after.md") === "one two", "disk written on B");
    await settle(300);
    await b.stop();
    b.fs.write = realWrite;
    const b2 = await restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    a.fs.userWrite("after.md", "one two three");
    await waitFor(() => b2.fs.text("after.md") === "one two three" && a.fs.text("after.md") === "one two three", "converged");
  });

  it("keeps a remote edit when the process dies between setLastHash and the write", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("before.md", "one");
    await waitFor(() => b.fs.text("before.md") === "one" && indexed(b, "before.md"), "base on B");
    const id = fileId(b, "before.md");
    await settle(400);
    const realWrite = b.fs.write.bind(b.fs);
    b.fs.write = async () => {
      throw new Error("killed before write");
    };
    a.fs.userWrite("before.md", "one two");
    await waitFor(async () => (await (b.engine as any).load(id)).ydoc.getText("body").toString() === "one two", "update applied on B");
    await settle(300);
    await b.stop();
    b.fs.write = realWrite;
    expect(b.fs.text("before.md")).toBe("one");
    const kv = await KV.open(`kv-${b.vaultId}`);
    expect(await kv.get<string>("lh:" + id)).toBe(fastHash("one"));
    kv.close();
    const b2 = await restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    await settle(500);
    a.fs.userWrite("before.md", "one two!");
    await waitFor(() => b2.fs.text("before.md") === "one two!" && a.fs.text("before.md") === "one two!", "converged with the remote edit kept", 3000);
  });

  it("settles on connected without duplicate pushes when the app suspends and resumes during resync", async () => {
    const [a, b] = await pairOf();
    const names = Array.from({ length: 8 }, (_, i) => `m${i}.md`);
    for (const n of names) a.fs.userWrite(n, "base " + n);
    await waitFor(() => names.every((n) => b.fs.text(n) === "base " + n && indexed(b, n)), "base on B");
    await settle(500);
    const before = Number(sql(server, "select count(*) from updates"));
    await offline(b);
    for (const n of names) b.fs.userWrite(n, "base " + n + " edited");
    await settle(400);
    for (let i = 0; i < 6; i++) {
      b.engine.resume();
      await settle(30 + i * 15);
      b.engine.pause();
      await settle(30);
    }
    b.engine.resume();
    await waitFor(() => names.every((n) => a.fs.text(n) === "base " + n + " edited"), "all edits on A");
    await settle(1000);
    expect(b.statuses[b.statuses.length - 1]).toBe("connected");
    expect(b.engine.summary().working).toBe(0);
    expect(b.engine.summary().unsynced).toBe(0);
    const pushes = b.engine.activity().filter((e) => e.kind === "push").length;
    const lostAcks = b.engine.activity().filter((e) => e.kind === "error" && e.message === "disconnected").length;
    expect(pushes).toBe(names.length);
    const rows = Number(sql(server, "select count(*) from updates")) - before;
    expect(rows).toBeGreaterThanOrEqual(names.length);
    expect(rows).toBeLessThanOrEqual(names.length + lostAcks);
  });
});
