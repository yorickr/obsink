import { dbName } from "../src/keys";
import { STATUS_TEXT, type StatusReason } from "../src/engine";
import { describe, expect, it } from "vitest";
import { withOidc } from "./support/issuer";
import {
  oidcLogin,
  makeClient,
  waitFor,
  settle,
  type TestClient,
  indexed,
  fileId,
  countingSocket,
} from "./support/client";
import { useCluster } from "./support/cluster";
import { FakeFS } from "./support/fs";
import { LoginRequired } from "../src/auth";
import { KV } from "../src/store";
import { fastHash } from "../src/util";

const cl = useCluster();

describe("two clients and the real server", () => {
  it("keeps its cursor when the answer of an older pull arrives after a live update", async () => {
    const frames = countingSocket();
    const a = await cl.client("A", { WebSocketCtor: frames.Ctor });
    a.fs.userWrite("late.md", "text");
    await waitFor(() => indexed(a, "late.md"), "indexed");
    await settle();
    const engine = a.engine as any;
    const doc = fileId(a, "late.md");
    expect(engine.state.doc(doc).cursor).toBe(1);
    frames.reset();
    engine.enqueue({ t: "synced", doc, seq: 0, after: 0 });
    await settle();
    expect(engine.state.doc(doc).cursor).toBe(1);
    expect(frames.sent["push"] ?? 0).toBe(0);
  });

  it("answers each caller that waits for the index at the same time", async () => {
    const a = await cl.client("A");
    const engine = a.engine as any;
    let answered = 0;
    for (const id of ["a".repeat(32), "b".repeat(32)]) void engine.learnFile(id).then(() => answered++);
    await waitFor(() => answered === 2, "both callers answered");
  });

  it("syncs a new note, an edit, and a delete", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("Notes/a.md", "hello");
    await waitFor(() => b.fs.text("Notes/a.md") === "hello", "note on B");
    a.fs.userWrite("Notes/a.md", "hello world");
    await waitFor(() => b.fs.text("Notes/a.md") === "hello world", "edit on B");
    a.fs.userRemove("Notes/a.md");
    await waitFor(() => !b.fs.files.has("Notes/a.md"), "delete on B");
  });

  it("removes the folders that are empty after a remote delete", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("a/b/c.md", "c");
    a.fs.userWrite("a/b/d.md", "d");
    await waitFor(() => b.fs.text("a/b/c.md") === "c" && b.fs.text("a/b/d.md") === "d", "notes on B");
    a.fs.userRemove("a/b/c.md");
    a.fs.userRemove("a/b/d.md");
    await waitFor(() => !b.fs.files.has("a/b/c.md") && !b.fs.files.has("a/b/d.md"), "delete on B");
    await waitFor(() => !b.fs.dirs.has("a/b") && !b.fs.dirs.has("a"), "folders gone on B");
  });

  it("removes the folders that are empty after a remote rename", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("x/y/c.md", "c");
    a.fs.userWrite("x/y/d.md", "d");
    a.fs.userWrite("k/keep.md", "keep");
    a.fs.userWrite("k/m/e.md", "e");
    await waitFor(
      () => ["x/y/c.md", "x/y/d.md", "k/keep.md", "k/m/e.md"].every((p) => b.fs.files.has(p)),
      "notes on B",
    );
    a.fs.userRename("x/y/c.md", "moved/c.md");
    a.fs.userRename("x/y/d.md", "moved/d.md");
    a.fs.userRename("k/m/e.md", "k/e.md");
    await waitFor(() => ["moved/c.md", "moved/d.md", "k/e.md"].every((p) => b.fs.files.has(p)), "moves on B");
    await waitFor(() => !b.fs.dirs.has("x/y") && !b.fs.dirs.has("x") && !b.fs.dirs.has("k/m"), "folders gone on B");
    expect(b.fs.files.has("k/keep.md")).toBe(true);
    expect(b.fs.dirs.has("k")).toBe(true);
  });

  it("keeps a folder that still has a file after a remote delete", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("a/keep.md", "k");
    a.fs.userWrite("a/b/c.md", "c");
    await waitFor(() => b.fs.text("a/keep.md") === "k" && b.fs.text("a/b/c.md") === "c", "notes on B");
    a.fs.userRemove("a/b/c.md");
    await waitFor(() => !b.fs.files.has("a/b/c.md"), "delete on B");
    await waitFor(() => !b.fs.dirs.has("a/b"), "a/b gone on B");
    expect(b.fs.dirs.has("a")).toBe(true);
  });

  it("does not echo its own writes back as edits", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("echo.md", "one");
    await waitFor(() => b.fs.text("echo.md") === "one", "note on B");
    await settle(400);
    const bWrites = b.fs.writes.filter((p) => p === "echo.md").length;
    a.fs.userWrite("echo.md", "one two");
    await waitFor(() => b.fs.text("echo.md") === "one two", "edit on B");
    await settle(400);
    expect(b.fs.writes.filter((p) => p === "echo.md").length - bWrites).toBe(1);
    expect(a.fs.text("echo.md")).toBe("one two");
  });

  it("merges concurrent edits to one note at character level", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("m.md", "the quick fox");
    await waitFor(() => b.fs.text("m.md") === "the quick fox", "base on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userWrite("m.md", "the quick brown fox");
    b.fs.userWrite("m.md", "the quick fox jumps");
    await settle(300);
    b.engine.resume();
    await waitFor(
      () => a.fs.text("m.md") === "the quick brown fox jumps" && b.fs.text("m.md") === "the quick brown fox jumps",
      "merged text",
    );
  });

  it("merges a rename with a concurrent edit", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("old.md", "line");
    await waitFor(() => b.fs.text("old.md") === "line", "base on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userRename("old.md", "folder/new.md");
    b.fs.userWrite("old.md", "line plus");
    await settle(300);
    b.engine.resume();
    await waitFor(
      () => a.fs.text("folder/new.md") === "line plus" && b.fs.text("folder/new.md") === "line plus",
      "renamed and edited",
    );
    expect(a.fs.files.has("old.md")).toBe(false);
    expect(b.fs.files.has("old.md")).toBe(false);
  });

  it("applies link rewrites as ordinary edits to other notes", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("target.md", "t");
    a.fs.userWrite("linker.md", "see [[target]]");
    await waitFor(() => b.fs.text("linker.md") === "see [[target]]" && b.fs.text("target.md") === "t", "base on B");
    a.fs.userRename("target.md", "renamed.md");
    a.fs.userWrite("linker.md", "see [[renamed]]");
    await waitFor(
      () => b.fs.text("linker.md") === "see [[renamed]]" && b.fs.text("renamed.md") === "t",
      "rename and rewrite on B",
    );
    expect(b.fs.files.has("target.md")).toBe(false);
  });

  it("applies an external edit to a closed file as small ops", async () => {
    const [a, b] = await cl.pairOf();
    const body = "paragraph one\n\nparagraph two\n\nparagraph three\n";
    a.fs.userWrite("ext.md", body);
    await waitFor(() => b.fs.text("ext.md") === body, "base on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userWrite("ext.md", body.replace("one", "ONE"));
    b.fs.userWrite("ext.md", body.replace("three", "THREE"));
    await settle(300);
    b.engine.resume();
    const want = body.replace("one", "ONE").replace("three", "THREE");
    await waitFor(() => a.fs.text("ext.md") === want && b.fs.text("ext.md") === want, "both external edits kept");
  });

  it("merges frontmatter properties edited on different devices", async () => {
    const [a, b] = await cl.pairOf();
    const base = "---\ntitle: A\nstatus: draft\n---\nbody\n";
    a.fs.userWrite("fm.md", base);
    await waitFor(() => b.fs.text("fm.md") === base, "base on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userWrite("fm.md", base.replace("title: A", "title: Z"));
    b.fs.userWrite("fm.md", base.replace("draft", "done"));
    await settle(300);
    b.engine.resume();
    const want = "---\ntitle: Z\nstatus: done\n---\nbody\n";
    await waitFor(() => a.fs.text("fm.md") === want && b.fs.text("fm.md") === want, "merged frontmatter");
  });

  it("syncs canvas files with key-level merge", async () => {
    const [a, b] = await cl.pairOf();
    const node = (id: string, x = 0) => ({ id, type: "text", text: id, x, y: 0, width: 50, height: 50 });
    const canvas = (nodes: object[]) => JSON.stringify({ nodes, edges: [] });
    a.fs.userWrite("c.canvas", canvas([node("n1")]));
    await waitFor(() => !!b.fs.text("c.canvas")?.includes("n1"), "canvas on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userWrite("c.canvas", canvas([node("n1"), node("n2")]));
    b.fs.userWrite("c.canvas", canvas([node("n1", 40), node("n3")]));
    await settle(300);
    b.engine.resume();
    const ids = (c: TestClient) => {
      try {
        const o = JSON.parse(c.fs.text("c.canvas") ?? "{}");
        return o.nodes
          .map((n: any) => `${n.id}@${n.x}`)
          .sort()
          .join(",");
      } catch {
        return "";
      }
    };
    try {
      await waitFor(() => ids(a) === "n1@40,n2@0,n3@0" && ids(b) === ids(a), "canvas merged");
    } catch (e) {
      console.log("CANVAS A", a.fs.text("c.canvas"), "\nCANVAS B", b.fs.text("c.canvas"));
      throw e;
    }
  });

  it("syncs yaml and json data files per key", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("t.base", "name: x\nviews: []\n");
    a.fs.userWrite("data.json", '{\n  "a": 1\n}\n');
    await waitFor(
      () => !!b.fs.text("t.base")?.includes("views") && !!b.fs.text("data.json")?.includes("a"),
      "data on B",
    );
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    a.fs.userWrite("data.json", '{\n  "a": 2\n}\n');
    b.fs.userWrite("data.json", '{\n  "a": 1,\n  "b": 3\n}\n');
    await settle(300);
    b.engine.resume();
    const parse = (c: TestClient) => {
      try {
        return JSON.stringify(JSON.parse(c.fs.text("data.json")!));
      } catch {
        return "";
      }
    };
    await waitFor(() => parse(a) === '{"a":2,"b":3}' && parse(b) === parse(a), "json merged");
  });

  it("syncs attachments as blobs", async () => {
    const [a, b] = await cl.pairOf();
    const bytes = new Uint8Array(5000).map((_, i) => (i * 7) % 256);
    a.fs.userWrite("img/pic.png", bytes);
    await waitFor(() => b.fs.files.has("img/pic.png"), "blob on B");
    expect([...(await b.fs.readBinary("img/pic.png"))]).toEqual([...bytes]);
    const bytes2 = bytes.map((x) => 255 - x);
    a.fs.userWrite("img/pic.png", bytes2);
    await waitFor(
      async () => [...(await b.fs.readBinary("img/pic.png"))].join() === [...bytes2].join(),
      "updated blob on B",
    );
  });

  it("syncs .obsidian config, workspace and graph files", async () => {
    const [a, b] = await cl.pairOf();
    const files = ["appearance", "workspace", "workspace-mobile", "workspaces", "graph"].map(
      (n) => `.obsidian/${n}.json`,
    );
    files.push(".obsidian/plugins/foo/data.json");
    for (const path of files) a.fs.userWrite(path, '{\n  "x": 1\n}\n');
    await waitFor(() => files.every((path) => !!b.fs.text(path)), "config on B");
  });

  it("syncs mobileToolbarCommands", async () => {
    const [a, b] = await cl.pairOf();
    b.fs.userWrite(".obsidian/app.json", '{\n  "showLineNumber": false,\n  "mobileToolbarCommands": ["b"]\n}\n');
    await waitFor(() => indexed(b, ".obsidian/app.json") && !!a.fs.text(".obsidian/app.json"), "app.json on A");
    expect(JSON.parse(a.fs.text(".obsidian/app.json")!).mobileToolbarCommands).toEqual(["b"]);
    a.fs.userWrite(".obsidian/app.json", '{\n  "showLineNumber": true,\n  "mobileToolbarCommands": ["a"]\n}\n');
    await waitFor(() => JSON.parse(b.fs.text(".obsidian/app.json") ?? "{}").showLineNumber === true, "shared key on B");
    await settle(400);
    expect(JSON.parse(b.fs.text(".obsidian/app.json")!).mobileToolbarCommands).toEqual(["a"]);
    expect(JSON.parse(a.fs.text(".obsidian/app.json")!).mobileToolbarCommands).toEqual(["a"]);
  });

  it("does not sync plugin code unless enabled", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite(".obsidian/plugins/foo/main.js", "code");
    a.fs.userWrite(".obsidian/plugins/foo/manifest.json", '{"id":"foo","version":"1.0.0"}');
    await settle(600);
    expect(b.fs.files.has(".obsidian/plugins/foo/main.js")).toBe(false);
  });

  it("keeps the server blind to paths and content", async () => {
    const [a] = await cl.pairOf();
    a.fs.userWrite("Secret Folder/needle-title.md", "needle-body-needle");
    await waitFor(() => indexed(a, "Secret Folder/needle-title.md"), "indexed");
    await settle(300);
    const { execFileSync } = await import("node:child_process");
    const dump = execFileSync("sqlite3", [`${cl.server.dir}/sync.db`, ".dump"], { maxBuffer: 1 << 26 }).toString();
    expect(dump).not.toContain("needle");
    expect(dump).not.toContain("Secret");
  });
});

describe("reconnect and recovery", () => {
  it("catches up after offline edits on both sides", async () => {
    const [a, b] = await cl.pairOf();
    a.fs.userWrite("r1.md", "base\n");
    await waitFor(() => b.fs.text("r1.md") === "base\n", "base on B");
    b.engine.pause();
    await waitFor(() => !b.engine.connected, "B offline");
    for (let i = 0; i < 5; i++) a.fs.userWrite("r1.md", "base\n" + "a".repeat(i + 1) + "\n");
    a.fs.userWrite("r2.md", "created while B offline");
    b.fs.userWrite("r3.md", "created offline on B");
    await settle(400);
    b.engine.resume();
    await waitFor(
      () => b.fs.text("r2.md") === "created while B offline" && a.fs.text("r3.md") === "created offline on B",
      "files cross over",
    );
    await waitFor(
      () => b.fs.text("r1.md") === a.fs.text("r1.md") && a.fs.text("r1.md")!.includes("aaaaa"),
      "r1 converged",
    );
  });

  it("restores local state from IndexedDB after a restart and syncs only what changed", async () => {
    const fsB = new FakeFS();
    const a = await makeClient(cl.server, "A", cl.master);
    const b1 = await makeClient(cl.server, "B", cl.master, { fs: fsB });
    cl.track(a, b1);
    await waitFor(() => a.engine.connected && b1.engine.connected, "connected");
    a.fs.userWrite("p.md", "persist");
    await waitFor(() => fsB.text("p.md") === "persist", "note on B");
    await settle(300);
    await b1.stop();
    a.fs.userWrite("p.md", "persist more");
    fsB.userWrite("q.md", "written while B app closed");
    const auth = (b1.engine as any).o.auth;
    const b2 = await makeClient(cl.server, "B", cl.master, { fs: fsB, vaultId: b1.vaultId, auth });
    cl.track(b2);
    await waitFor(
      () => fsB.text("p.md") === "persist more" && a.fs.text("q.md") === "written while B app closed",
      "caught up",
    );
  });

  it("downloads a blob that no note links to after a restart", async () => {
    const fsB = new FakeFS();
    const a = await makeClient(cl.server, "A", cl.master);
    const b1 = await makeClient(cl.server, "B", cl.master, { fs: fsB });
    cl.track(a, b1);
    await waitFor(() => a.engine.connected && b1.engine.connected, "connected");
    await b1.stop();
    const bytes = new Uint8Array(4000).map((_, i) => (i * 3) % 256);
    a.fs.userWrite("files/lonely.pdf", bytes);
    await waitFor(
      () => a.engine.files.values().some((r) => r.path === "files/lonely.pdf" && r.rev > 0 && !!r.blob),
      "A indexed",
    );
    const auth = (b1.engine as any).o.auth;
    const b2 = await makeClient(cl.server, "B", cl.master, { fs: fsB, vaultId: b1.vaultId, auth });
    cl.track(b2);
    await waitFor(() => fsB.files.has("files/lonely.pdf"), "blob on B");
    expect([...(await fsB.readBinary("files/lonely.pdf"))]).toEqual([...bytes]);
  });

  it("does not download a blob again that was deleted locally", async () => {
    const fsB = new FakeFS();
    const a = await makeClient(cl.server, "A", cl.master);
    const b1 = await makeClient(cl.server, "B", cl.master, { fs: fsB });
    cl.track(a, b1);
    await waitFor(() => a.engine.connected && b1.engine.connected, "connected");
    a.fs.userWrite("gone.png", new Uint8Array(2000).fill(9));
    await waitFor(() => fsB.files.has("gone.png"), "blob on B");
    await settle(300);
    await b1.stop();
    fsB.files.delete("gone.png");
    const auth = (b1.engine as any).o.auth;
    const b2 = await makeClient(cl.server, "B", cl.master, { fs: fsB, vaultId: b1.vaultId, auth });
    cl.track(b2);
    await waitFor(() => a.engine.files.values().some((r) => r.path === "gone.png" && r.deleted), "deleted in index");
    await waitFor(() => !a.fs.files.has("gone.png"), "delete on A");
    await settle(500);
    expect(fsB.files.has("gone.png")).toBe(false);
  });

  it("adopts a file created on two devices at the same path while offline", async () => {
    const [a, b] = await cl.pairOf();
    a.engine.pause();
    b.engine.pause();
    await settle(200);
    a.fs.userWrite("same.md", "from A");
    b.fs.userWrite("same.md", "from B");
    await settle(300);
    a.engine.resume();
    await waitFor(() => indexed(a, "same.md"), "A indexed");
    b.engine.resume();
    await waitFor(() => {
      const names = [...b.fs.files.keys()].filter((p) => p.startsWith("same"));
      return names.length === 2 && [...a.fs.files.keys()].filter((p) => p.startsWith("same")).length === 2;
    }, "both versions kept");
    const texts = [...b.fs.files.entries()]
      .filter(([p]) => p.startsWith("same"))
      .map(([, f]) => new TextDecoder().decode(f.data))
      .sort();
    expect(texts).toEqual(["from A", "from B"]);
  });
});

describe("a saved record without a format", () => {
  const layout = (name: string) => `{\n  "active": "${name}"\n}\n`;
  const active = (c: TestClient, path: string) => JSON.parse(c.fs.text(path) || "{}").active;

  async function syncedPair(paths: string[]): Promise<[TestClient, TestClient]> {
    const [a, b] = await cl.pairOf();
    for (const path of paths) a.fs.userWrite(path, layout("a"));
    await waitFor(() => paths.every((path) => active(b, path) === "a"), "layouts on B");
    await settle(300);
    await b.stop();
    return [a, b];
  }

  async function dropFormat(kv: KV, c: TestClient, path: string): Promise<string> {
    const id = fileId(c, path);
    await kv.set("index:" + id, { ...(await kv.get<object>("index:" + id)), format: null });
    return id;
  }

  async function expectLaterChanges(a: TestClient, b: TestClient, paths: string[]): Promise<void> {
    for (const path of paths) a.fs.userWrite(path, layout("a2"));
    await waitFor(() => paths.every((path) => active(b, path) === "a2"), "later layouts on B");
  }

  it("takes the other device's layout and keeps its own as a conflict copy", async () => {
    const path = ".obsidian/workspace.json";
    const [a, b1] = await syncedPair([path]);
    const kv = await KV.open(dbName(b1.vaultId));
    const id = await dropFormat(kv, b1, path);
    for (const key of ["lh:", "st:", "cur:"]) await kv.del(key + id);
    kv.close();
    indexedDB.deleteDatabase(`${b1.vaultId}:doc:${id}`);
    b1.fs.userWrite(path, layout("b"));

    const b = await cl.restartAs(b1, b1.fs);

    await waitFor(() => active(b, path) === "a", "layout of A on B");
    const copies = b.fs.paths().filter((p) => p !== path && p.startsWith(".obsidian/workspace"));
    expect(copies.map((p) => b.fs.text(p))).toEqual([layout("b")]);
    await expectLaterChanges(a, b, [path]);
  });

  it("takes the other device's layout after it synced the file as text", async () => {
    const own = new Map([
      [".obsidian/workspace.json", layout("b")],
      [".obsidian/workspace-mobile.json", ""],
    ]);
    const paths = [...own.keys()];
    const [a, b1] = await syncedPair(paths);
    const kv = await KV.open(dbName(b1.vaultId));
    for (const [path, text] of own) {
      const id = await dropFormat(kv, b1, path);
      b1.fs.userWrite(path, text);
      await kv.set("lh:" + id, fastHash(text));
      await kv.set("st:" + id, await b1.fs.stat(path));
    }
    kv.close();

    const b = await cl.restartAs(b1, b1.fs);

    await waitFor(() => paths.every((path) => active(b, path) === "a"), "layouts of A on B");
    await expectLaterChanges(a, b, paths);
  });
});

describe("compaction and history", () => {
  it("compacts through a client and restores an earlier version", async () => {
    const a = await makeClient(cl.server, "A", cl.master, { compactAfter: 3 });
    cl.track(a);
    await waitFor(() => a.engine.connected, "connected");
    a.fs.userWrite("h.md", "version one");
    await waitFor(() => indexed(a, "h.md"), "indexed");
    await settle(300);
    expect(await a.engine.compactNow("h.md")).toBe(true);
    a.fs.userWrite("h.md", "version two");
    let versions: { upto: number }[] = [];
    await waitFor(async () => {
      await settle(100);
      await a.engine.compactNow("h.md");
      versions = await a.engine.listVersions("h.md");
      return versions.length >= 2;
    }, "two versions");
    const texts = [];
    for (const v of versions) texts.push(await a.engine.versionText("h.md", v.upto));
    expect(texts).toContain("version one");
    const oldest = versions[0];
    await a.engine.restoreVersion("h.md", oldest.upto);
    await waitFor(() => a.fs.text("h.md") === "version one", "restored");
  });

  it("serves a new device from snapshot plus tail after compaction", async () => {
    const a = await makeClient(cl.server, "A", cl.master, { compactAfter: 2 });
    cl.track(a);
    await waitFor(() => a.engine.connected, "connected");
    a.fs.userWrite("s.md", "start");
    await waitFor(() => indexed(a, "s.md"), "indexed");
    for (let i = 0; i < 4; i++) {
      a.fs.userWrite("s.md", "start " + i);
      await settle(150);
    }
    await a.engine.compactNow("s.md");
    a.fs.userWrite("s.md", "final");
    await settle(300);
    const c = await makeClient(cl.server, "C", cl.master);
    cl.track(c);
    await waitFor(() => c.fs.text("s.md") === "final", "new device converged");
  });
});

describe("login methods", () => {
  it("an OIDC device and a device-key device sync with each other", async () => {
    const { issuer, env } = await withOidc();
    cl.onCleanup(() => issuer.stop());
    await cl.replaceServer(env);
    const a = await makeClient(cl.server, "A", cl.master);
    const b = await makeClient(cl.server, "B", cl.master, { auth: await oidcLogin(cl.server, "B") });
    cl.track(a, b);
    await waitFor(() => a.engine.connected && b.engine.connected, "both connected");
    a.fs.userWrite("from-a.md", "key");
    b.fs.userWrite("from-b.md", "oidc");
    await waitFor(() => b.fs.text("from-a.md") === "key" && a.fs.text("from-b.md") === "oidc", "both ways");
  });

  it("keeps the socket open past the session expiry with reauth", async () => {
    // The device renews the session at half of its life, so a busy machine has 6 s for the renewal.
    await cl.replaceServer({ OBSINK_SESSION_TTL_SECS: "12" });
    const [a, b] = await cl.pairOf();
    const before = a.statuses.filter((s) => s === "offline").length;
    await settle(13_500);
    expect(a.engine.connected).toBe(true);
    expect(a.statuses.filter((s) => s === "offline").length).toBe(before);
    b.fs.userWrite("late.md", "after expiry");
    await waitFor(() => a.fs.text("late.md") === "after expiry", "note on A after expiry");
  });

  it("asks to log in again when the refresh token stops working", async () => {
    const { issuer, env } = await withOidc();
    cl.onCleanup(() => issuer.stop());
    await cl.replaceServer({ ...env, OBSINK_SESSION_TTL_SECS: "3" });
    const auth = await oidcLogin(cl.server, "B");
    const b = await makeClient(cl.server, "B", cl.master, { auth });
    cl.track(b);
    await waitFor(() => b.engine.connected, "connected");
    await fetch(`${issuer.url}/revoke-refresh`, { method: "POST" });
    await expect(auth.session(true)).rejects.toBeInstanceOf(LoginRequired);
    const details: string[] = [];
    (b.engine as any).o.onStatus = (s: string, d?: StatusReason) => details.push(`${s}:${d ? STATUS_TEXT[d] : ""}`);
    await waitFor(() => details.includes("error:log in again"), "log in again");
  });
});
