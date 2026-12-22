import type { MassDeleteRule } from "../src/settings";
import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { SodiumCodec } from "../src/crypto";
import { sql } from "./support/server";
import { withOidc } from "./support/issuer";
import {
  type TestClient,
  oidcLogin,
  makeClient,
  waitFor,
  settle,
  indexed,
  fileId,
  idbBody,
  gatedHttp,
  countingSocket,
  sleep,
} from "./support/client";
import { useCluster } from "./support/cluster";
import { rawClient } from "./support/raw";
import { fetchHttp, type Http } from "../src/http";

const cl = useCluster();

describe("blob download retry", () => {
  it("retries_failed_blob_download", async () => {
    let failed = 0;
    const http: Http = {
      request(method, url, opts) {
        if (method === "GET" && url.includes("/blob/") && failed === 0) {
          failed++;
          return Promise.resolve({ status: 500, bytes: new Uint8Array(), json: () => ({}) });
        }
        return fetchHttp.request(method, url, opts);
      },
    };
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { http });
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    const pic = new Uint8Array(3000).map((_, i) => i % 251);
    a.fs.userWrite("att/retry.png", pic);
    await waitFor(() => failed === 1, "first download failed");
    expect(b.fs.files.has("att/retry.png")).toBe(false);
    await waitFor(
      async () =>
        b.fs.files.has("att/retry.png") && [...(await b.fs.readBinary("att/retry.png"))].join() === [...pic].join(),
      "file on B after retry",
    );
    expect(b.engine.activity().some((e) => e.kind === "error" && e.path === "att/retry.png")).toBe(true);
  });
});

describe("invalid file", () => {
  it("warns once for an invalid JSON file and clears the state when it parses", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("bad.json", '{"a":1}');
    await waitFor(() => b.fs.text("bad.json")?.includes('"a"') === true, "json on B");
    await settle(300);
    const id = fileId(a, "bad.json");
    const warns = () => a.engine.activity().filter((e) => e.kind === "error" && e.path === "bad.json").length;
    a.fs.userWrite("bad.json", '{"a":');
    await waitFor(() => warns() === 1, "one warning");
    await a.engine.reconcile(id);
    await settle(300);
    expect(warns()).toBe(1);
    expect(a.engine.state.doc(id).invalid).toBe(true);
    a.fs.userWrite("bad.json", '{"a":2}');
    await waitFor(() => !a.engine.state.doc(id).invalid, "state cleared");
    expect(warns()).toBe(1);
  });
});

describe("long-offline device", () => {
  it("does not revert newer remote edits when an old disk copy meets fresh client state", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("stale.md", "version one");
    await waitFor(() => b.fs.text("stale.md") === "version one", "v1 on B");
    const old = b.fs.clone();
    a.fs.userWrite("stale.md", "version two, newer");
    await waitFor(() => b.fs.text("stale.md") === "version two, newer", "v2 on B");
    await settle(300);
    expect(await a.engine.compactNow("stale.md")).toBe(true);
    await b.stop();
    const auth = (b.engine as any).o.auth;
    const c = await makeClient(cl.server, "C", cl.master, { fs: old, auth });
    cl.track(c);
    await settle(2500);
    expect(a.fs.text("stale.md")).toContain("two, newer");
    expect(c.fs.text("stale.md")).toContain("two, newer");
  });

  it("keeps A's offline edit when B deleted the file, and B gets it as a new file", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("del.md", "base");
    await waitFor(() => b.fs.text("del.md") === "base" && indexed(b, "del.md"), "base on B");
    const id = fileId(a, "del.md");
    await cl.offline(a);
    b.fs.userRemove("del.md");
    a.fs.userWrite("del.md", "base plus offline edit of A");
    await settle(300);
    expect(a.engine.state.doc(id).dirty).toBe(true);
    a.engine.resume();
    await waitFor(() => b.fs.text("del.md") === "base plus offline edit of A", "edit on B as new file");
    expect(a.fs.text("del.md")).toBe("base plus offline edit of A");
    expect(fileId(a, "del.md")).not.toBe(id);
  });

  it("keeps B's offline edit when A deletes the file, and A gets it as a new file", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("rev.md", "base");
    await waitFor(() => b.fs.text("rev.md") === "base" && indexed(b, "rev.md"), "base on B");
    const id = fileId(b, "rev.md");
    await cl.offline(b);
    a.fs.userRemove("rev.md");
    await waitFor(
      () => a.engine.files.values().some((r) => r.file === id && r.deleted && r.rev > 0),
      "tombstone indexed",
    );
    b.fs.userWrite("rev.md", "base plus offline edit of B");
    await settle(300);
    b.engine.resume();
    await waitFor(() => a.fs.text("rev.md") === "base plus offline edit of B", "edit on A as new file");
    expect(b.fs.text("rev.md")).toBe("base plus offline edit of B");
    expect(fileId(b, "rev.md")).not.toBe(id);
  });

  it("keeps_unedited_note_on_remote_delete: removes an unedited note", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("plain.md", "base");
    await waitFor(() => b.fs.text("plain.md") === "base" && indexed(b, "plain.md"), "base on B");
    b.fs.userRemove("plain.md");
    await waitFor(() => !a.fs.files.has("plain.md"), "file removed on A");
    await settle(400);
    expect(b.fs.files.has("plain.md")).toBe(false);
    expect(a.fs.files.has("plain.md")).toBe(false);
  });

  it("keeps an attachment edited offline as a conflict copy and writes the remote one to the path", async () => {
    const gate = gatedHttp();
    const a = await makeClient(cl.server, "A", cl.master, { http: gate.http });
    const b = await makeClient(cl.server, "B", cl.master);
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    const base = new Uint8Array(3000).map((_, i) => i % 251);
    a.fs.userWrite("att/pic.png", base);
    await waitFor(() => b.fs.files.has("att/pic.png") && indexed(a, "att/pic.png"), "blob on B");
    await settle(300);
    await cl.offline(a);
    gate.down = true;
    const mine = new Uint8Array(3000).fill(1);
    a.fs.userWrite("att/pic.png", mine);
    await waitFor(() => a.engine.state.fileIds((e) => e.blobPending).length > 0, "A blob pending");
    const theirs = new Uint8Array(3500).fill(2);
    b.fs.userWrite("att/pic.png", theirs);
    await waitFor(
      () =>
        b.engine.files
          .values()
          .some(
            (r) =>
              r.path === "att/pic.png" && r.rev > 0 && r.blob && !b.engine.state.fileIds((e) => e.blobPending).length,
          ),
      "B replaced",
    );
    await settle(300);
    gate.down = false;
    a.engine.resume();
    await waitFor(() => {
      const f = a.fs.files.get("att/pic.png");
      return !!f && [...f.data].join() === [...theirs].join();
    }, "A overwritten");
    await settle(500);
    const copies = a.fs.paths().filter((p) => p !== "att/pic.png");
    expect(copies).toHaveLength(1);
    expect([...(await a.fs.readBinary(copies[0]))].join()).toBe([...mine].join());
    const pending = a.engine.conflicts.pendingConflicts();
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe("blob");
    expect(pending[0].path).toBe(copies[0]);
  });

  it("sends one message per update after a very old log without snapshot, and compacts later", async () => {
    const count = 2000;
    const a = await makeClient(cl.server, "A", cl.master);
    cl.track(a);
    await waitFor(() => a.engine.connected, "A connected");
    a.fs.userWrite("log.md", "x");
    await waitFor(() => indexed(a, "log.md"), "indexed");
    await settle(300);
    const id = fileId(a, "log.md");
    const state = Y.encodeStateAsUpdate((await (a.engine as any).loadDoc(id)).ydoc);
    const auth = (a.engine as any).o.auth;
    await a.stop();

    const codec = await SodiumCodec.create(cl.master);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    const body = doc.getText("body");
    for (let i = 0; i < count; i++) body.insert(body.length, ".");
    const raw = await rawClient(cl.server, auth);
    for (let i = 0; i < count; i += 100)
      await Promise.all(updates.slice(i, i + 100).map((u) => raw.push(id, codec.seal("update", id, u))));
    raw.close();
    expect(sql(cl.server, `select seq from docseq where doc_id = '${id}'`)).toBe(String(count + 1));
    expect(sql(cl.server, "select count(*) from snapshots")).toBe("0");

    const frames = countingSocket();
    const b = await makeClient(cl.server, "B", cl.master, { WebSocketCtor: frames.Ctor });
    cl.track(b);
    await waitFor(() => b.fs.text("log.md")?.length === count + 1, "B has the text");
    expect(frames.received["update"]).toBeGreaterThanOrEqual(count + 1);
    expect(frames.received["snapshot"] ?? 0).toBe(0);

    const bb = await (b.engine as any).loadDoc(id);
    bb.ydoc.transact(() => bb.ydoc.getText("body").insert(0, "!"), "local");
    await waitFor(async () => (await b.engine.listVersions("log.md")).length === 1, "B compacted");
  });

  it("starts compaction after 10 updates for a doc that never had a snapshot, not after 200", async () => {
    const a = await makeClient(cl.server, "A", cl.master);
    cl.track(a);
    await waitFor(() => a.engine.connected, "A connected");
    a.fs.userWrite("young.md", "x");
    await waitFor(() => indexed(a, "young.md"), "indexed");
    for (let i = 0; i < 12; i++) {
      a.fs.userWrite("young.md", "x" + ".".repeat(i + 1));
      await settle(120);
    }
    await waitFor(async () => (await a.engine.listVersions("young.md")).length === 1, "first snapshot");
  });

  it("keeps an attachment edit made offline on a device when the file was deleted elsewhere and its blob collected", async () => {
    await cl.replaceServer({ OBSINK_BLOB_RETENTION_DAYS: "0", OBSINK_GC_INTERVAL_SECS: "1" });
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("gc/pic.png", new Uint8Array(2000).fill(7));
    await waitFor(() => b.fs.files.has("gc/pic.png") && indexed(a, "gc/pic.png"), "blob on B");
    await settle(300);
    expect(readdirSync(join(cl.server.dir, "blobs")).length).toBe(1);
    sql(cl.server, "update blobs set created = created - 7200");
    await cl.offline(b);
    a.fs.userRemove("gc/pic.png");
    await waitFor(() => readdirSync(join(cl.server.dir, "blobs")).length === 0, "blob collected");
    const edit = new Uint8Array(2000).fill(8);
    b.fs.userWrite("gc/pic.png", edit);
    await settle(300);
    b.engine.resume();
    await waitFor(() => b.engine.connected, "B connected");
    await settle(1500);
    const kept = [...b.fs.files.values()].some((f) => f.data.length === 2000 && f.data[0] === 8);
    expect(kept).toBe(true);
  });
});

describe("auth expiry while offline", () => {
  it("asks to log in again and completes the push after the login", async () => {
    const { issuer, env } = await withOidc();
    cl.onCleanup(() => issuer.stop());
    await cl.replaceServer({ ...env, OBSINK_SESSION_TTL_SECS: "3" });
    const tokens = new Map<string, string>();
    const auth = await oidcLogin(cl.server, "A", tokens);
    const a = await makeClient(cl.server, "A", cl.master, { auth });
    const b = await makeClient(cl.server, "B", cl.master);
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    a.fs.userWrite("auth.md", "one");
    await waitFor(() => b.fs.text("auth.md") === "one" && indexed(a, "auth.md"), "base on B");
    await cl.offline(a);
    await fetch(`${issuer.url}/revoke-refresh`, { method: "POST" });
    await settle(2200);
    a.fs.userWrite("auth.md", "one two");
    a.fs.userWrite("offline-new.md", "created while logged out");
    await settle(300);
    a.engine.resume();
    await waitFor(() => a.details.includes("error:log in again"), "log in again");
    expect(a.engine.connected).toBe(false);
    expect(b.fs.text("auth.md")).toBe("one");
    await oidcLogin(cl.server, "A", tokens);
    a.engine.reconnectNow();
    await waitFor(() => a.engine.connected, "A connected again");
    await waitFor(
      () => b.fs.text("auth.md") === "one two" && b.fs.text("offline-new.md") === "created while logged out",
      "push complete on B",
    );
    expect(a.engine.summary().unsynced).toBe(0);
  });
});

describe("write_skips_when_disk_changed", () => {
  it("keeps a local edit made between read and write, then reconciles again", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("race.md", "top\n\nmiddle\n\nbottom\n");
    await waitFor(() => b.fs.text("race.md") === "top\n\nmiddle\n\nbottom\n" && indexed(b, "race.md"), "base on B");
    await settle(300);
    const edited = "top\n\nmiddle\n\nbottom\n\nlocal edit\n";
    let raced = false;
    const before = a.fs.writes.length;
    a.fs.beforeWrite = (p) => {
      raced = true;
      a.fs.userWrite(p, edited);
    };
    b.fs.userWrite("race.md", "remote edit\n\ntop\n\nmiddle\n\nbottom\n");
    await waitFor(() => raced, "write raced on A");
    await settle(1500);
    expect(a.fs.text("race.md")).toContain("local edit");
    expect(a.fs.text("race.md")).toContain("remote edit");
    await waitFor(() => b.fs.text("race.md") === a.fs.text("race.md"), "A and B converge");
    expect(b.fs.text("race.md")).toContain("local edit");
    expect(b.fs.text("race.md")).toContain("remote edit");
  });

  it("overlapping_race_keeps_local_text", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("clash.md", "top\n\nmiddle\n\nbottom\n");
    await waitFor(() => b.fs.text("clash.md") === "top\n\nmiddle\n\nbottom\n" && indexed(b, "clash.md"), "base on B");
    await settle(300);
    const edited = "top\n\nmiddle local\n\nbottom\n";
    let raced = false;
    const before = a.fs.writes.length;
    a.fs.beforeWrite = (p) => {
      raced = true;
      a.fs.userWrite(p, edited);
    };
    b.fs.userWrite("clash.md", "top\n\nmiddle remote\n\nbottom\n");
    await waitFor(() => raced, "write raced on A");
    await settle(1500);
    expect(a.fs.text("clash.md")).toBe(edited);
    expect(a.fs.writes.slice(before)).not.toContain("clash.md");
    await waitFor(() => b.fs.text("clash.md") === a.fs.text("clash.md"), "A and B converge");
  });
});

describe("plugin mass-delete guard", () => {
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

  async function restartWith(
    c: TestClient,
    answer: boolean,
    calls: unknown[][],
    massDelete?: MassDeleteRule,
  ): Promise<TestClient> {
    await c.stop();
    const auth = (c.engine as any).o.auth;
    const next = await makeClient(cl.server, c.name, cl.master, {
      fs: c.fs,
      vaultId: c.vaultId,
      auth,
      massDelete,
      confirmMassDelete: async (...args) => {
        calls.push(args);
        return answer;
      },
    });
    cl.track(next);
    return next;
  }

  it("asks once when two scans run at the same time", async () => {
    const [a] = await synced();
    await a.stop();
    for (const n of names) a.fs.files.delete(n);
    const calls: unknown[][] = [];
    const a2 = await restartWith(a, true, calls);
    await waitFor(() => a2.engine.connected, "connected");
    await Promise.all([a2.engine.scan(), a2.engine.scan(), a2.engine.scan()]);
    await settle(500);
    expect(calls.length).toBe(1);
  });

  for (const [fileCount, asked] of [
    [30, 0],
    [10, 1],
  ]) {
    it(`takes fileCount ${fileCount} from the rule`, async () => {
      const [a, b] = await synced();
      await a.stop();
      for (const n of names) a.fs.files.delete(n);
      const calls: unknown[][] = [];
      const a2 = await restartWith(a, false, calls, { fileCount, percentMinFiles: 30, percent: 25 });
      if (asked) await waitFor(() => a2.details.includes("error:stopped: mass delete"), "stopped status");
      else await waitFor(() => names.every((n) => !b.fs.files.has(n)), "deletes on B");
      expect(calls.length).toBe(asked);
    });
  }

  for (const answer of [false, true]) {
    it(`local_mass_delete_asks: answer ${answer}`, async () => {
      const [a, b] = await synced();
      await a.stop();
      for (const n of names) a.fs.files.delete(n);
      const calls: unknown[][] = [];
      const a2 = await restartWith(a, answer, calls);
      await waitFor(() => calls.length > 0, "guard asked");
      expect(calls[0][2]).toBe("local deletes");
      expect(calls[0][0]).toBe(25);
      if (answer) {
        await waitFor(() => names.every((n) => !b.fs.files.has(n)), "deletes on B");
      } else {
        await waitFor(() => a2.details.includes("error:stopped: mass delete"), "stopped status");
        await settle(500);
        expect(names.every((n) => b.fs.files.has(n))).toBe(true);
        expect(a2.engine.summary().lastError?.message).toContain("local deletes");
      }
      expect(calls.length).toBe(1);
    });

    it(`remote_mass_delete_asks: answer ${answer}`, async () => {
      const [a, b] = await synced();
      await b.stop();
      for (const n of names) a.fs.userRemove(n);
      await waitFor(() => names.every((n) => !indexed(a, n)), "deletes indexed");
      await settle(500);
      const calls: unknown[][] = [];
      const b2 = await restartWith(b, answer, calls);
      await waitFor(() => calls.length > 0, "guard asked");
      expect(calls[0][2]).toBe("remote deletes");
      if (answer) {
        await waitFor(() => names.every((n) => !b.fs.files.has(n)), "files removed on B");
      } else {
        await waitFor(() => b2.details.includes("error:stopped: mass delete"), "stopped status");
        await settle(500);
        expect(names.every((n) => b.fs.files.has(n))).toBe(true);
      }
      expect(calls.length).toBe(1);
    });
  }
});

describe("scan rename detection", () => {
  async function restart(c: TestClient): Promise<TestClient> {
    await c.stop();
    const auth = (c.engine as any).o.auth;
    const next = await makeClient(cl.server, c.name, cl.master, { fs: c.fs, vaultId: c.vaultId, auth });
    cl.track(next);
    return next;
  }

  it("makes no second file when a file event arrives while a scan matches a rename", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("img/a.png", new Uint8Array([1, 2, 3, 4]));
    await waitFor(() => b.fs.files.has("img/a.png") && indexed(a, "img/a.png"), "synced");
    const id = fileId(a, "img/a.png");
    await settle();
    a.fs.files.set("img/b.png", a.fs.files.get("img/a.png")!);
    a.fs.files.delete("img/a.png");
    const engine = a.engine as any;
    const match = engine.matchRenames.bind(engine);
    engine.matchRenames = async (...args: unknown[]) => {
      engine.matchRenames = match;
      engine.notifyModified("img/b.png");
      await sleep(500);
      return match(...args);
    };
    await a.engine.scan();
    await settle();
    expect(a.fs.paths()).toEqual(["img/b.png"]);
    expect(b.fs.paths()).toEqual(["img/b.png"]);
    expect(fileId(a, "img/b.png")).toBe(id);
  });

  for (const [label, from, to, body] of [
    ["note", "old/n.md", "new/n2.md", "note body to rename"],
    ["blob", "img/a.png", "img/b.png", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])],
  ] as const) {
    it(`offline_rename_keeps_file_id: ${label}`, async () => {
      const [a, b] = await cl.pairOf();
      a.fs.userWrite(from, body as string | Uint8Array);
      await waitFor(() => b.fs.files.has(from) && indexed(a, from), "synced");
      const id = fileId(a, from);
      await settle(300);
      await a.stop();
      a.fs.userRename(from, to);
      const a2 = await restart(a);
      await waitFor(() => indexed(a2, to), "renamed record indexed");
      expect(fileId(a2, to)).toBe(id);
      await waitFor(() => b.fs.files.has(to) && !b.fs.files.has(from), "rename on B");
      expect(a2.fs.files.has(from)).toBe(false);
    });
  }

  it("two_identical_new_files_match_once", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("one.md", "same text here");
    await waitFor(() => b.fs.files.has("one.md") && indexed(a, "one.md"), "synced");
    const id = fileId(a, "one.md");
    await settle(300);
    await a.stop();
    a.fs.userRename("one.md", "two.md");
    a.fs.userWrite("three.md", "same text here");
    const a2 = await restart(a);
    await waitFor(() => indexed(a2, "two.md") && indexed(a2, "three.md"), "both indexed");
    const ids = [fileId(a2, "two.md"), fileId(a2, "three.md")];
    expect(ids.filter((x) => x === id).length).toBe(1);
    expect(new Set(ids).size).toBe(2);
  });
});
