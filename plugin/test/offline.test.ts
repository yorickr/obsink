import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { SodiumCodec } from "../src/crypto";
import {
  startServer,
  startIssuer,
  oidcEnv,
  oidcLogin,
  makeClient,
  makeMaster,
  waitFor,
  settle,
  indexed,
  fileId,
  idbBody,
  gatedHttp,
  countingSocket,
  rawClient,
  sql,
  FakeFS,
  type TestServer,
  type TestClient,
  type TestIssuer,
} from "./harness";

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

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("long-offline device", () => {
  it("applies an old disk copy with fresh client state as a local edit that reverts newer remote edits", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("stale.md", "version one");
    await waitFor(() => b.fs.text("stale.md") === "version one", "v1 on B");
    const old = b.fs.clone();
    a.fs.userWrite("stale.md", "version two, newer");
    await waitFor(() => b.fs.text("stale.md") === "version two, newer", "v2 on B");
    await settle(300);
    expect(await a.engine.compactNow("stale.md")).toBe(true);
    await b.stop();
    const auth = (b.engine as any).o.auth;
    const c = await makeClient(server, "C", master, { fs: old, auth });
    clients.push(c);
    await waitFor(() => a.fs.text("stale.md") === "version one" && c.fs.text("stale.md") === "version one", "old text everywhere");
  });

  it("removes a file on A that B deleted while A edited it offline, and keeps A's edits only in IndexedDB", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("del.md", "base");
    await waitFor(() => b.fs.text("del.md") === "base" && indexed(b, "del.md"), "base on B");
    const id = fileId(a, "del.md");
    await offline(a);
    b.fs.userRemove("del.md");
    a.fs.userWrite("del.md", "base plus offline edit of A");
    await settle(300);
    expect((a.engine as any).dirty.has(id)).toBe(true);
    a.engine.resume();
    await waitFor(() => !a.fs.files.has("del.md"), "file removed on A");
    await settle(400);
    expect(a.fs.files.has("del.md")).toBe(false);
    expect(b.fs.files.has("del.md")).toBe(false);
    expect(await idbBody(a.vaultId, id)).toContain("offline edit of A");
  });

  it("loses B's offline edits when A deletes the file", async () => {
    const [a, b] = await pairOf();
    a.fs.userWrite("rev.md", "base");
    await waitFor(() => b.fs.text("rev.md") === "base" && indexed(b, "rev.md"), "base on B");
    const id = fileId(b, "rev.md");
    await offline(b);
    a.fs.userRemove("rev.md");
    await waitFor(() => [...a.engine.files.values()].some((r) => r.file === id && r.deleted && r.rev > 0), "tombstone indexed");
    b.fs.userWrite("rev.md", "base plus offline edit of B");
    await settle(300);
    b.engine.resume();
    await waitFor(() => !b.fs.files.has("rev.md"), "file removed on B");
    await settle(400);
    expect(a.fs.files.has("rev.md")).toBe(false);
    expect(b.fs.files.has("rev.md")).toBe(false);
    expect(await idbBody(b.vaultId, id)).toContain("offline edit of B");
  });

  it("overwrites an attachment that was edited offline with the remote one and makes no conflict copy", async () => {
    const gate = gatedHttp();
    const a = await makeClient(server, "A", master, { http: gate.http });
    const b = await makeClient(server, "B", master);
    clients.push(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    const base = new Uint8Array(3000).map((_, i) => i % 251);
    a.fs.userWrite("att/pic.png", base);
    await waitFor(() => b.fs.files.has("att/pic.png") && indexed(a, "att/pic.png"), "blob on B");
    await settle(300);
    await offline(a);
    gate.down = true;
    const mine = new Uint8Array(3000).fill(1);
    a.fs.userWrite("att/pic.png", mine);
    await waitFor(() => (a.engine as any).blobPending.size > 0, "A blob pending");
    const theirs = new Uint8Array(3500).fill(2);
    b.fs.userWrite("att/pic.png", theirs);
    await waitFor(() => [...b.engine.files.values()].some((r) => r.path === "att/pic.png" && r.rev > 0 && r.blob && !(b.engine as any).blobPending.size), "B replaced");
    await settle(300);
    gate.down = false;
    a.engine.resume();
    await waitFor(async () => [...(await a.fs.readBinary("att/pic.png"))].join() === [...theirs].join(), "A overwritten");
    await settle(500);
    expect(a.fs.paths()).toEqual(["att/pic.png"]);
    expect(b.fs.paths()).toEqual(["att/pic.png"]);
  });

  it("sends one message per update after a very old log without snapshot, and compacts later", async () => {
    const count = 2000;
    const a = await makeClient(server, "A", master);
    clients.push(a);
    await waitFor(() => a.engine.connected, "A connected");
    a.fs.userWrite("log.md", "x");
    await waitFor(() => indexed(a, "log.md"), "indexed");
    await settle(300);
    const id = fileId(a, "log.md");
    const state = Y.encodeStateAsUpdate((await (a.engine as any).load(id)).ydoc);
    const auth = (a.engine as any).o.auth;
    await a.stop();

    const codec = await SodiumCodec.create(master);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    const body = doc.getText("body");
    for (let i = 0; i < count; i++) body.insert(body.length, ".");
    const raw = await rawClient(server, auth);
    for (let i = 0; i < count; i += 100) await Promise.all(updates.slice(i, i + 100).map((u) => raw.push(id, codec.seal("update", id, u))));
    raw.close();
    expect(sql(server, `select seq from docseq where doc_id = '${id}'`)).toBe(String(count + 1));
    expect(sql(server, "select count(*) from snapshots")).toBe("0");

    const frames = countingSocket();
    const b = await makeClient(server, "B", master, { WebSocketCtor: frames.Ctor });
    clients.push(b);
    await waitFor(() => b.fs.text("log.md")?.length === count + 1, "B has the text", 60000);
    expect(frames.received["update"]).toBeGreaterThanOrEqual(count + 1);
    expect(frames.received["snapshot"] ?? 0).toBe(0);

    const bb = await (b.engine as any).load(id);
    bb.ydoc.transact(() => bb.ydoc.getText("body").insert(0, "!"), "local");
    await waitFor(async () => (await b.engine.listVersions("log.md")).length === 1, "B compacted", 15000);
  }, 120000);

  it("starts compaction after 10 updates for a doc that never had a snapshot, not after 200", async () => {
    const a = await makeClient(server, "A", master);
    clients.push(a);
    await waitFor(() => a.engine.connected, "A connected");
    a.fs.userWrite("young.md", "x");
    await waitFor(() => indexed(a, "young.md"), "indexed");
    for (let i = 0; i < 12; i++) {
      a.fs.userWrite("young.md", "x" + ".".repeat(i + 1));
      await settle(120);
    }
    await waitFor(async () => (await a.engine.listVersions("young.md")).length === 1, "first snapshot", 10000);
  });

  it("removes the blob of a file deleted elsewhere and drops a local edit made after the return", async () => {
    server.stop();
    server = await startServer({ OBSINK_BLOB_RETENTION_DAYS: "0", OBSINK_GC_INTERVAL_SECS: "1" });
    const [a, b] = await pairOf();
    a.fs.userWrite("gc/pic.png", new Uint8Array(2000).fill(7));
    await waitFor(() => b.fs.files.has("gc/pic.png") && indexed(a, "gc/pic.png"), "blob on B");
    await settle(300);
    expect(readdirSync(join(server.dir, "blobs")).length).toBe(1);
    await offline(b);
    a.fs.userRemove("gc/pic.png");
    await waitFor(() => readdirSync(join(server.dir, "blobs")).length === 0, "blob collected", 10000);
    b.fs.userWrite("gc/pic.png", new Uint8Array(2000).fill(8));
    await settle(300);
    b.engine.resume();
    await waitFor(() => !b.fs.files.has("gc/pic.png"), "file removed on B");
    await settle(500);
    expect(a.fs.files.has("gc/pic.png")).toBe(false);
    await waitFor(() => readdirSync(join(server.dir, "blobs")).length === 0, "orphan blob of the edit collected", 10000);
  });
});

describe("auth expiry while offline", () => {
  let issuer: TestIssuer | null = null;
  afterEach(() => {
    issuer?.stop();
    issuer = null;
  });

  it("asks to log in again and completes the push after the login", async () => {
    issuer = await startIssuer();
    server.stop();
    server = await startServer({ ...oidcEnv(issuer), OBSINK_SESSION_TTL_SECS: "3" });
    const tokens = new Map<string, string>();
    const auth = await oidcLogin(server, "A", tokens);
    const a = await makeClient(server, "A", master, { auth });
    const b = await makeClient(server, "B", master);
    clients.push(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    a.fs.userWrite("auth.md", "one");
    await waitFor(() => b.fs.text("auth.md") === "one" && indexed(a, "auth.md"), "base on B");
    await offline(a);
    await fetch(`${issuer.url}/revoke-refresh`, { method: "POST" });
    await settle(2200);
    a.fs.userWrite("auth.md", "one two");
    a.fs.userWrite("offline-new.md", "created while logged out");
    await settle(300);
    a.engine.resume();
    await waitFor(() => a.details.includes("error:log in again"), "log in again", 10000);
    expect(a.engine.connected).toBe(false);
    expect(b.fs.text("auth.md")).toBe("one");
    await oidcLogin(server, "A", tokens);
    a.engine.reconnectNow();
    await waitFor(() => a.engine.connected, "A connected again");
    await waitFor(() => b.fs.text("auth.md") === "one two" && b.fs.text("offline-new.md") === "created while logged out", "push complete on B");
    expect(a.engine.summary().unsynced).toBe(0);
  });
});
