import { META, PREFIX, dbName } from "../src/keys";
import { describe, expect, it } from "vitest";
import { backupData, restoreCommand, restoreData, sql } from "./support/server";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeClient, waitFor, settle, sleep, indexed, fileId, type TestClient } from "./support/client";
import { FakeFS } from "./support/fs";
import { useCluster } from "./support/cluster";
import { rawClient } from "./support/raw";
import * as Y from "yjs";
import { KV } from "../src/store";
import { fastHash } from "../src/util";

const cl = useCluster();

describe("server restored from an old backup", () => {
  it("finishes running file tasks before stop returns", async () => {
    const a = await cl.client("A");
    let done = false;
    void (a.engine as any).lock("file", async () => {
      await sleep(200);
      done = true;
    });
    await a.engine.stop();
    expect(done).toBe(true);
  });

  it("resets the docs through seq < cur, pulls the whole index again, and announces the files the backup lacks", async () => {
    const [a, b] = await cl.pairOf();
    await a.stop();
    await b.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    const b2 = await makeClient(cl.server, "B", cl.master, {
      fs: b.fs,
      vaultId: b.vaultId,
      auth: (b.engine as any).o.auth,
    });
    cl.track(a2, b2);
    await waitFor(() => a2.engine.connected && b2.engine.connected, "both connected");
    a2.fs.userWrite("only-old.md", "written before the data loss");
    await waitFor(
      () => b2.fs.text("only-old.md") === "written before the data loss" && indexed(a2, "only-old.md"),
      "synced before the loss",
    );
    await settle(300);
    expect(sql(cl.server, "select count(*) from files")).toBe("1");
    const revBefore = (a2.engine as any).indexRev;
    expect(revBefore).toBe(1);
    expect(await (a2.engine as any).o.kv.get(META.INDEX_REV)).toBe(1);

    await a2.stop();
    await b2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();
    expect(sql(cl.server, "select count(*) from files")).toBe("0");

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    cl.track(a3);
    await waitFor(() => a3.engine.connected, "A connected after restore");
    await waitFor(() => sql(cl.server, "select count(*) from files") === "1", "A announces only-old.md");
    await settle(800);
    expect(a3.fs.text("only-old.md")).toBe("written before the data loss");

    const b3 = await makeClient(cl.server, "B", cl.master, {
      fs: b2.fs,
      vaultId: b2.vaultId,
      auth: (b2.engine as any).o.auth,
    });
    cl.track(b3);
    await waitFor(() => b3.engine.connected, "B connected after restore");
    await settle(500);
    expect((b3.engine as any).indexRev).toBe(1);
    await b3.stop();

    a3.fs.userWrite("after-loss.md", "created after the restore");
    await waitFor(() => indexed(a3, "after-loss.md"), "new file indexed");
    expect(sql(cl.server, "select count(*) from files")).toBe("2");

    const b4 = await makeClient(cl.server, "B", cl.master, {
      fs: b3.fs,
      vaultId: b3.vaultId,
      auth: (b3.engine as any).o.auth,
    });
    cl.track(b4);
    await waitFor(
      () => b4.fs.text("after-loss.md") === "created after the restore",
      "B pulls the entry written after the restore",
    );

    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(() => c.fs.text("after-loss.md") === "created after the restore", "fresh device gets the new file");
    await settle(500);
    expect(c.fs.text("only-old.md")).toBe("written before the data loss");
  });

  it("announces the files created after the backup from both devices, and later edits reach the other device", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("base.md", "base");
    await waitFor(() => b.fs.text("base.md") === "base" && indexed(a, "base.md"), "base synced");
    await a.stop();
    await b.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    const b2 = await makeClient(cl.server, "B", cl.master, {
      fs: b.fs,
      vaultId: b.vaultId,
      auth: (b.engine as any).o.auth,
    });
    cl.track(a2, b2);
    await waitFor(() => a2.engine.connected && b2.engine.connected, "both connected");
    a2.fs.userWrite("post-a.md", "written on A after the backup");
    b2.fs.userWrite("post-b.md", "written on B after the backup");
    await waitFor(() => indexed(a2, "post-a.md") && indexed(b2, "post-b.md"), "both files indexed");
    await settle(300);
    await a2.stop();
    await b2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    const b3 = await makeClient(cl.server, "B", cl.master, {
      fs: b2.fs,
      vaultId: b2.vaultId,
      auth: (b2.engine as any).o.auth,
    });
    cl.track(a3, b3);
    await waitFor(() => a3.engine.connected && b3.engine.connected, "both connected after restore");
    await settle(500);

    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(
      () =>
        c.fs.text("post-a.md") === "written on A after the backup" &&
        c.fs.text("post-b.md") === "written on B after the backup",
      "fresh device gets both files",
    );

    a3.fs.userWrite("post-a.md", "edited on A after the restore");
    await waitFor(() => b3.fs.text("post-a.md") === "edited on A after the restore", "edit on A reaches B");
  });

  it("announces an attachment created after the backup", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("base.md", "base");
    await waitFor(() => b.fs.text("base.md") === "base" && indexed(a, "base.md"), "base synced");
    await a.stop();
    await b.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    cl.track(a2);
    await waitFor(() => a2.engine.connected, "A connected");
    a2.fs.userWrite("img.png", new Uint8Array([1, 2, 3, 4, 5]));
    await waitFor(() => indexed(a2, "img.png"), "attachment indexed");
    await settle(300);
    await a2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    cl.track(a3);
    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(
      () => c.fs.files.has("img.png") && c.fs.files.get("img.png")!.data.length === 5,
      "fresh device gets the attachment",
    );
  });

  it("does not bring back a file deleted after the backup", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("gone.md", "gone");
    await waitFor(() => b.fs.text("gone.md") === "gone" && indexed(a, "gone.md"), "gone synced");
    await a.stop();
    await b.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    const b2 = await makeClient(cl.server, "B", cl.master, {
      fs: b.fs,
      vaultId: b.vaultId,
      auth: (b.engine as any).o.auth,
    });
    cl.track(a2, b2);
    await waitFor(() => a2.engine.connected && b2.engine.connected, "both connected");
    a2.fs.userRemove("gone.md");
    await waitFor(() => !indexed(a2, "gone.md"), "delete indexed");
    await settle(300);
    await a2.stop();
    await b2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    const b3 = await makeClient(cl.server, "B", cl.master, {
      fs: b2.fs,
      vaultId: b2.vaultId,
      auth: (b2.engine as any).o.auth,
    });
    cl.track(a3, b3);
    await waitFor(() => a3.engine.connected && b3.engine.connected, "both connected after restore");
    await settle(800);
    expect(a3.fs.files.has("gone.md")).toBe(false);
    expect(b3.fs.files.has("gone.md")).toBe(false);

    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await settle(800);
    expect(c.fs.files.has("gone.md")).toBe(false);
    expect(sql(cl.server, "select count(*) from files where deleted = 1")).toBe("1");
  });

  it("finishes a reannounce that was interrupted after the reset", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("base.md", "base");
    await waitFor(() => b.fs.text("base.md") === "base" && indexed(a, "base.md"), "base synced");
    await a.stop();
    await b.stop();
    await cl.restart();
    const backup = backupData(cl.server);

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    cl.track(a2);
    await waitFor(() => a2.engine.connected, "A connected");
    a2.fs.userWrite("post-a.md", "written on A after the backup");
    await waitFor(() => indexed(a2, "post-a.md"), "post-a indexed");
    await settle(300);

    const e = a2.engine as any;
    await e.resetIndexRev();
    await a2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const a3 = await makeClient(cl.server, "A", cl.master, { fs: a2.fs, vaultId: a2.vaultId, auth: e.o.auth });
    cl.track(a3);
    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(() => c.fs.text("post-a.md") === "written on A after the backup", "fresh device gets post-a");
  });
});

describe("server restored with a new epoch", () => {
  it("epoch_change_resets_index: pulls all entries although the server rev passes the old indexRev", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("first.md", "first");
    await waitFor(() => b.fs.text("first.md") === "first" && indexed(a, "first.md"), "first synced");
    await settle(300);
    await a.stop();
    await b.stop();
    await cl.server.halt();
    const backup = backupData(cl.server);
    await cl.restart();

    const a2 = await makeClient(cl.server, "A", cl.master, {
      fs: a.fs,
      vaultId: a.vaultId,
      auth: (a.engine as any).o.auth,
    });
    cl.track(a2);
    await waitFor(() => a2.engine.connected, "A connected");
    await settle();
    a2.fs.userWrite("x1.md", "x1");
    a2.fs.userWrite("x2.md", "x2");
    await waitFor(() => indexed(a2, "x1.md") && indexed(a2, "x2.md"), "x files indexed");
    await settle(300);
    const oldRev = (a2.engine as any).indexRev;
    expect(oldRev).toBe(3);
    await a2.stop();
    await cl.server.halt();
    restoreCommand(cl.server, backup);
    await cl.restart();

    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(() => c.engine.connected, "C connected");
    for (const n of ["c1", "c2", "c3", "c4"]) c.fs.userWrite(n + ".md", n);
    await waitFor(() => ["c1", "c2", "c3", "c4"].every((n) => indexed(c, n + ".md")), "c files indexed");
    await settle(300);
    expect(Number(sql(cl.server, "select max(rev) from files"))).toBeGreaterThan(oldRev);

    const a3 = await makeClient(cl.server, "A", cl.master, {
      fs: a2.fs,
      vaultId: a2.vaultId,
      auth: (a2.engine as any).o.auth,
    });
    cl.track(a3);
    await waitFor(() => a3.engine.connected, "A reconnected");
    for (const n of ["c1", "c2", "c3", "c4"]) await waitFor(() => a3.fs.text(n + ".md") === n, n + " on A");
    expect(a3.fs.text("first.md")).toBe("first");
  });
});

describe("undecryptable update on the server", () => {
  it("is skipped by applyRemote, keeps the cursor before it, and blocks compaction", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("bad.md", "good text");
    await waitFor(() => b.fs.text("bad.md") === "good text" && indexed(a, "bad.md"), "base on B");
    const id = fileId(a, "bad.md");
    await settle(300);

    const raw = await rawClient(cl.server, (a.engine as any).o.auth);
    const garbage = new Uint8Array(64).map((_, i) => (i * 37) % 256);
    const r = await raw.push(id, garbage);
    expect(r.t).toBe("ack");
    expect(r.seq).toBe(2);
    raw.close();
    await settle(500);
    expect(b.engine.state.doc(id).cursor).toBe(1);
    expect(b.fs.text("bad.md")).toBe("good text");

    a.fs.userWrite("bad.md", "good text plus more");
    await waitFor(() => b.fs.text("bad.md") === "good text plus more", "later edit arrives");

    await cl.offline(b);
    b.engine.resume();
    await waitFor(() => b.engine.connected, "B reconnected");
    await settle(500);
    expect(b.engine.state.doc(id).cursor).toBe(1);
    expect(b.fs.text("bad.md")).toBe("good text plus more");

    await b.engine.compactNow("bad.md");
    expect(sql(cl.server, `select count(*) from snapshots where doc_id = '${id}'`)).toBe("0");
  });
});

describe("index revision", () => {
  it("is stored when the server acks an index put", async () => {
    const [a] = await cl.pairOf();
    a.fs.userWrite("rev.md", "one");
    await waitFor(() => indexed(a, "rev.md"), "indexed");
    await settle(300);
    const rev = (a.engine as any).indexRev;
    expect(rev).toBeGreaterThan(0);
    expect(await (a.engine as any).o.kv.get(META.INDEX_REV)).toBe(rev);
  });
});

describe("cursor persistence", () => {
  it("cursor_is_written_after_doc_state", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("order.md", "first");
    await waitFor(() => b.fs.text("order.md") === "first" && indexed(a, "order.md"), "base on B");
    const id = fileId(a, "order.md");
    await settle(300);

    const readStored = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(`${b.vaultId}:doc:${id}`);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const g = db.transaction("updates", "readonly").objectStore("updates").getAll();
          g.onsuccess = () => {
            const d = new Y.Doc();
            for (const u of g.result as Uint8Array[]) Y.applyUpdate(d, u);
            db.close();
            resolve(d.getText("body").toString());
          };
          g.onerror = () => reject(g.error);
        };
      });

    const seen: boolean[] = [];
    const orig = b.kv.set.bind(b.kv);
    b.kv.set = async (key: string, value: unknown) => {
      if (key === PREFIX.CURSOR + id) seen.push((await readStored()) === "first second");
      return orig(key, value);
    };
    a.fs.userWrite("order.md", "first second");
    await waitFor(() => b.fs.text("order.md") === "first second", "remote edit on B");
    await waitFor(() => seen.length > 0, "cursor written");
    expect(seen.every((x) => x)).toBe(true);
  });
});

describe("local client state", () => {
  it("does not write an empty file over a note when only the per-doc IndexedDB databases are gone", async () => {
    const [a, b] = await cl.pairOf();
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
    const b2 = await cl.restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    await settle(500);
    a.fs.userWrite("idb.md", "important content, edited on A");
    await settle(1500);
    expect(b2.fs.text("idb.md")).not.toBe("");
    expect(b2.fs.text("idb.md")).toBe("important content, edited on A");
  });

  it("keeps the disk and the stored hash in agreement when the process dies after the write", async () => {
    const [a, b] = await cl.pairOf();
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
    const b2 = await cl.restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    a.fs.userWrite("after.md", "one two three");
    await waitFor(
      () => b2.fs.text("after.md") === "one two three" && a.fs.text("after.md") === "one two three",
      "converged",
    );
  });

  it("keeps a remote edit when the process dies between setLastHash and the write", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("before.md", "one");
    await waitFor(() => b.fs.text("before.md") === "one" && indexed(b, "before.md"), "base on B");
    const id = fileId(b, "before.md");
    await settle(400);
    const realWrite = b.fs.write.bind(b.fs);
    b.fs.write = async () => {
      throw new Error("killed before write");
    };
    a.fs.userWrite("before.md", "one two");
    await waitFor(
      async () => (await (b.engine as any).loadDoc(id)).ydoc.getText("body").toString() === "one two",
      "update applied on B",
    );
    await settle(300);
    await b.stop();
    b.fs.write = realWrite;
    expect(b.fs.text("before.md")).toBe("one");
    const kv = await KV.open(dbName(b.vaultId));
    expect(await kv.get<string>(PREFIX.LAST_HASH + id)).toBe(fastHash("one"));
    kv.close();
    const b2 = await cl.restartAs(b, b.fs);
    await waitFor(() => b2.engine.connected, "B2 connected");
    await settle(500);
    a.fs.userWrite("before.md", "one two!");
    await waitFor(
      () => b2.fs.text("before.md") === "one two!" && a.fs.text("before.md") === "one two!",
      "converged with the remote edit kept",
    );
  });

  it("settles on connected without duplicate pushes when the app suspends and resumes during resync", async () => {
    const [a, b] = await cl.pairOf();
    const names = Array.from({ length: 8 }, (_, i) => `m${i}.md`);
    for (const n of names) a.fs.userWrite(n, "base " + n);
    await waitFor(() => names.every((n) => b.fs.text(n) === "base " + n && indexed(b, n)), "base on B");
    await settle(500);
    const before = Number(sql(cl.server, "select count(*) from updates"));
    await cl.offline(b);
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
    const rows = Number(sql(cl.server, "select count(*) from updates")) - before;
    expect(rows).toBeGreaterThanOrEqual(names.length);
    expect(rows).toBeLessThanOrEqual(names.length + lostAcks);
  });
});

describe("old copies after a reset of the sync state", () => {
  async function deletedOnServer(a: TestClient, path: string, content: string | Uint8Array): Promise<void> {
    a.fs.userWrite(path, content);
    await waitFor(() => indexed(a, path), path + " indexed");
    await settle(400);
    a.fs.userRemove(path);
    await waitFor(
      () => sql(cl.server, "select count(*) from files where deleted = 1") === "1",
      path + " deleted on the server",
    );
  }

  async function reset(files: Record<string, string | Uint8Array>): Promise<TestClient> {
    const fs = new FakeFS();
    for (const [p, c] of Object.entries(files)) fs.userWrite(p, c);
    const b = await cl.client("B", { fs });
    await settle(800);
    return b;
  }

  it("resolve_remove_removes_file", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "old text");
    const b = await reset({ "gone.md": "old text" });
    expect(b.fs.files.has("gone.md")).toBe(true);
    expect(b.engine.pendingOldCopies().map((p) => p.path)).toEqual(["gone.md"]);
    await b.engine.resolveOldCopy("gone.md", "remove");
    expect(b.fs.files.has("gone.md")).toBe(false);
    expect(sql(cl.server, "select count(*) from files")).toBe("1");
    expect(a.fs.files.has("gone.md")).toBe(false);
  });

  it("deleted_copy_with_old_mtime_is_asked", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "old text");
    const b = await reset({ "gone.md": "old text" });
    await settle(400);
    expect(b.fs.text("gone.md")).toBe("old text");
    expect(b.engine.pendingOldCopies().map((p) => p.path)).toEqual(["gone.md"]);
    expect(sql(cl.server, "select count(*) from files where deleted = 0")).toBe("0");
    expect(a.fs.files.has("gone.md")).toBe(false);
  });

  it("resolve_keep_creates_new_file", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "old text");
    const b = await reset({ "gone.md": "old text" });
    await b.engine.resolveOldCopy("gone.md", "keep");
    expect(b.engine.pendingOldCopies()).toEqual([]);
    await waitFor(() => a.fs.text("gone.md") === "old text", "kept file on A");
  });

  it("deleted_copy_with_new_mtime_is_created", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "old text");
    const fs = new FakeFS();
    fs.userWrite("gone.md", "old text");
    fs.files.get("gone.md")!.mtime = Date.now() + 3_600_000;
    const b = await cl.client("B", { fs });
    expect(b.engine.pendingOldCopies()).toEqual([]);
    await waitFor(() => a.fs.text("gone.md") === "old text", "new file on A");
  });

  it("syncs a recreated note with the same content as a new file", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "same text");
    const b = await cl.client("B");
    await settle(800);
    expect(b.fs.files.has("gone.md")).toBe(false);
    a.fs.userWrite("gone.md", "same text");
    await waitFor(() => b.fs.text("gone.md") === "same text", "recreated note on B");
    expect(a.fs.text("gone.md")).toBe("same text");
  });

  it("uploads a changed copy of a deleted note as a new file", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "gone.md", "old text");
    await reset({ "gone.md": "new text" });
    await waitFor(() => a.fs.text("gone.md") === "new text", "new file on A");
  });

  it("removes an old copy of a deleted blob", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "pic.png", Uint8Array.from([1, 2, 3, 4]));
    const b = await reset({ "pic.png": Uint8Array.from([1, 2, 3, 4]) });
    await b.engine.resolveOldCopy("pic.png", "remove");
    expect(b.fs.files.has("pic.png")).toBe(false);
    expect(sql(cl.server, "select count(*) from files")).toBe("1");
  });

  it("uploads a copy of a deleted blob whose server blob is gone", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "pic.png", Uint8Array.from([1, 2, 3, 4]));
    for (const f of readdirSync(join(cl.server.dir, "blobs"))) rmSync(join(cl.server.dir, "blobs", f));
    await reset({ "pic.png": Uint8Array.from([1, 2, 3, 4]) });
    await waitFor(() => a.fs.files.get("pic.png")?.data.length === 4, "new file on A");
  });

  it("moved_copy_is_removed", async () => {
    const a = await cl.client("A");
    a.fs.userWrite("old.md", "moved text");
    await waitFor(() => indexed(a, "old.md"), "indexed");
    await settle(400);
    a.fs.userRename("old.md", "new.md");
    await waitFor(() => indexed(a, "new.md"), "renamed");
    await settle(400);
    const b = await reset({ "old.md": "moved text" });
    await waitFor(() => b.fs.text("new.md") === "moved text", "new path on B");
    expect(b.fs.paths()).toEqual(["new.md"]);
    expect(b.engine.pendingOldCopies()).toEqual([]);
    expect(sql(cl.server, "select count(*) from files")).toBe("1");
  });

  it("uploads a new note with the same text as a note on disk", async () => {
    const a = await cl.client("A");
    a.fs.userWrite("template.md", "same text");
    await waitFor(() => indexed(a, "template.md"), "indexed");
    await settle(400);
    await reset({ "template.md": "same text", "copy.md": "same text" });
    await waitFor(() => a.fs.text("copy.md") === "same text", "copy on A");
  });

  it("uploads an empty new file", async () => {
    const a = await cl.client("A");
    await deletedOnServer(a, "empty.md", "");
    await reset({ "empty.md": "" });
    await waitFor(() => a.fs.text("empty.md") === "", "empty file on A");
  });
});

describe("restore of deleted files and blob versions", () => {
  it("restores_deleted_note", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("n.md", "first");
    await waitFor(() => b.fs.text("n.md") === "first" && indexed(a, "n.md"), "synced");
    await settle(300);
    a.fs.userWrite("n.md", "first and the last edit");
    await waitFor(() => b.fs.text("n.md") === "first and the last edit", "edit synced");
    const id = fileId(a, "n.md");
    a.fs.userRemove("n.md");
    await waitFor(
      () => b.fs.text("n.md") === undefined && b.engine.listDeleted().some((d) => d.file === id),
      "deleted on B",
    );
    const path = await b.engine.restoreDeleted(id);
    expect(path).toBe("n.md");
    await waitFor(
      () => b.fs.text("n.md") === "first and the last edit" && a.fs.text("n.md") === "first and the last edit",
      "restored on both",
    );
  });

  it("restores_deleted_blob", async () => {
    const [a, b] = await cl.pairOf();
    const bytes = Uint8Array.from([9, 8, 7, 6, 5]);
    a.fs.userWrite("pic.png", bytes);
    await waitFor(() => b.fs.files.get("pic.png")?.data.length === 5 && indexed(a, "pic.png"), "synced");
    await settle(300);
    const id = fileId(a, "pic.png");
    a.fs.userRemove("pic.png");
    await waitFor(
      () => !b.fs.files.has("pic.png") && b.engine.listDeleted().some((d) => d.file === id),
      "deleted on B",
    );
    expect(await b.engine.restoreDeleted(id)).toBe("pic.png");
    expect([...b.fs.files.get("pic.png")!.data]).toEqual([...bytes]);
    await waitFor(() => a.fs.files.get("pic.png")?.data.length === 5, "restored on A");
  });

  it("restore_uses_unique_path_when_taken", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("t.md", "old text");
    await waitFor(() => b.fs.text("t.md") === "old text" && indexed(a, "t.md"), "synced");
    await settle(300);
    const id = fileId(a, "t.md");
    a.fs.userRemove("t.md");
    await waitFor(() => b.fs.text("t.md") === undefined, "deleted on B");
    b.fs.userWrite("t.md", "new text");
    await waitFor(() => a.fs.text("t.md") === "new text", "new file on A");
    const path = await b.engine.restoreDeleted(id);
    expect(path).not.toBe("t.md");
    expect(path).toContain("t (conflict B");
    await waitFor(() => b.fs.text(path) === "old text" && a.fs.text(path) === "old text", "restored beside");
    expect(b.fs.text("t.md")).toBe("new text");
  });

  it("restores_old_blob_version", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("img.png", Uint8Array.from([1, 1, 1]));
    await waitFor(() => b.fs.files.get("img.png")?.data.length === 3 && indexed(a, "img.png"), "synced");
    await settle(300);
    a.fs.userWrite("img.png", Uint8Array.from([2, 2, 2, 2]));
    await waitFor(() => b.fs.files.get("img.png")?.data.length === 4, "second version synced");
    await settle(300);
    const list = await b.engine.blobs.listBlobVersions("img.png");
    expect(list.length).toBe(2);
    expect(list[0].size).toBeGreaterThan(0);
    expect(list.every((v) => v.device === "A")).toBe(true);
    await b.engine.blobs.restoreBlobVersion("img.png", list[1].rev);
    expect([...b.fs.files.get("img.png")!.data]).toEqual([1, 1, 1]);
    await waitFor(() => [...(a.fs.files.get("img.png")?.data ?? [])].join() === "1,1,1", "old version on A");
    expect((await a.engine.blobs.listBlobVersions("img.png")).length).toBe(3);
  });
});
