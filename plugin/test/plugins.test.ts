import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer, backupData, restoreData, makeClient, makeMaster, waitFor, settle, type ClientOptions, type TestServer, type TestClient } from "./harness";
import { cmpVersion, dropKeys, keepKeys, type PluginHooks } from "../src/engine";

let server: TestServer;
let master: Uint8Array;
const clients: TestClient[] = [];
const P = ".obsidian/plugins/foo/";

async function client(name: string, o: ClientOptions = {}): Promise<TestClient> {
  const c = await makeClient(server, name, master, o);
  clients.push(c);
  await waitFor(() => c.engine.connected, name + " connected");
  return c;
}

function hooks() {
  const log: string[] = [];
  const h: PluginHooks = {
    removing: async (id) => void log.push("removing " + id),
    bundleWritten: (id, info) => void log.push(`bundle ${id} ${info?.version ?? "-"} ${info?.from ?? "-"}`),
    configWritten: (path) => void log.push("config " + path),
    caughtUp: () => {},
  };
  return { h, log };
}

function install(c: TestClient, version: string, code = "code " + version): void {
  c.fs.userWrite(P + "main.js", code);
  c.fs.userWrite(P + "styles.css", ".x{}");
  c.fs.userWrite(P + "lib/x.wasm", new Uint8Array([0, 97, 115, 109]));
  c.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version }));
}

const version = (c: TestClient) => (c.fs.text(P + "manifest.json") ? JSON.parse(c.fs.text(P + "manifest.json")!).version : null);

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stop().catch(() => {});
  server.stop();
});

describe("plugin bundles", () => {
  it("does not send or apply plugin files when the toggle is off", async () => {
    const a = await client("A", { syncPluginCode: true });
    const b = await client("B");
    b.fs.userWrite(P + "main.js", "local on B");
    install(a, "1.0.0");
    await waitFor(() => a.engine.summary().unsynced === 0 && !!a.engine.recByPath(P + "manifest.json")?.rev, "A indexed");
    await settle(600);
    expect(b.fs.text(P + "main.js")).toBe("local on B");
    expect(b.fs.files.has(P + "manifest.json")).toBe(false);
    a.fs.userRemove(P + "main.js");
    await settle(600);
    expect(b.fs.text(P + "main.js")).toBe("local on B");
  });

  it("writes the other files before manifest.json and reports the version and the sender", async () => {
    const a = await client("A", { syncPluginCode: true });
    const { h, log } = hooks();
    const b = await client("B", { syncPluginCode: true, plugins: h });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0" && log.includes("bundle foo 1.0.0 A"), "bundle on B");
    expect(b.fs.text(P + "main.js")).toBe("code 1.0.0");
    expect([...(await b.fs.readBinary(P + "lib/x.wasm"))]).toEqual([0, 97, 115, 109]);
    const w = b.fs.writes.filter((p) => p.startsWith(P));
    expect(w[w.length - 1]).toBe(P + "manifest.json");

    b.fs.writes.length = 0;
    a.fs.userWrite(P + "main.js", "code 1.1.0");
    a.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version: "1.1.0" }));
    await waitFor(() => version(b) === "1.1.0", "update on B");
    expect(b.fs.text(P + "main.js")).toBe("code 1.1.0");
    expect(b.fs.writes.filter((p) => p.startsWith(P))).toEqual([P + "main.js", P + "manifest.json"]);
    await settle(400);
    expect(a.engine.summary().unsynced).toBe(0);
  });

  it("disables a plugin before its files are deleted", async () => {
    const a = await client("A", { syncPluginCode: true });
    const { h, log } = hooks();
    const b = await client("B", { syncPluginCode: true, plugins: h });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "bundle on B");
    for (const f of ["main.js", "styles.css", "lib/x.wasm", "manifest.json"]) a.fs.userRemove(P + f);
    await waitFor(() => ![...b.fs.files.keys()].some((p) => p.startsWith(P)), "folder gone on B");
    expect(log).toContain("removing foo");
  });

  it("deletes a plugin with its data.json on all devices", async () => {
    const { h: ha, log: la } = hooks();
    const a = await client("A", { syncPluginCode: true, plugins: ha });
    const { h: hb, log: lb } = hooks();
    const b = await client("B", { syncPluginCode: true, plugins: hb });
    install(a, "1.0.0");
    a.fs.userWrite(P + "data.json", JSON.stringify({ x: 1 }));
    await waitFor(() => version(b) === "1.0.0" && !!b.fs.text(P + "data.json"), "plugin on B");
    await a.engine.deletePlugin("foo");
    expect(la).toContain("removing foo");
    expect([...a.fs.files.keys()].filter((p) => p.startsWith(P))).toEqual([]);
    await waitFor(() => ![...b.fs.files.keys()].some((p) => p.startsWith(P)), "plugin gone on B");
    expect(lb).toContain("removing foo");
    expect(a.engine.remotePlugins()).toEqual([]);
  });

  it("keeps an excluded plugin out of sync on one device", async () => {
    const a = await client("A", { syncPluginCode: true });
    const excludedPlugins: string[] = [];
    const b = await client("B", { syncPluginCode: true, excludedPlugins });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "1.0.0 on B");
    excludedPlugins.push("foo");

    a.fs.userWrite(P + "main.js", "code 1.1.0");
    a.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version: "1.1.0" }));
    await waitFor(() => !!a.engine.recByPath(P + "manifest.json")?.rev && a.engine.summary().unsynced === 0, "1.1.0 indexed");
    await settle(600);
    expect(version(b)).toBe("1.0.0");
    expect(b.engine.remotePlugins()).toEqual(["foo"]);

    for (const f of ["main.js", "styles.css", "lib/x.wasm", "manifest.json"]) b.fs.userRemove(P + f);
    await settle(600);
    await b.engine.scan();
    await settle(300);
    expect(version(a)).toBe("1.1.0");
    expect(a.engine.recByPath(P + "manifest.json")?.deleted).toBe(false);

    excludedPlugins.length = 0;
    await b.engine.pluginToggled(["foo"]);
    await waitFor(() => version(b) === "1.1.0", "1.1.0 on B");
    expect(b.fs.text(P + "main.js")).toBe("code 1.1.0");
    expect(b.fs.text(P + "styles.css")).toBe(".x{}");
    await settle(300);
    expect(version(a)).toBe("1.1.0");
  });

  it("does not upload a plugin whose manifest.json does not parse", async () => {
    const a = await client("A", { syncPluginCode: true });
    const b = await client("B", { syncPluginCode: true });
    a.fs.userWrite(P + "main.js", "code");
    a.fs.userWrite(P + "manifest.json", "{ half");
    await settle(800);
    expect(a.engine.recByPath(P + "main.js")?.rev ?? 0).toBe(0);
    expect(b.fs.files.has(P + "main.js")).toBe(false);
  });

  it("refuses an older bundle that a restored server serves", async () => {
    const a = await client("A", { syncPluginCode: true });
    const b = await client("B", { syncPluginCode: true });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "1.0.0 on B");
    await settle(300);
    await a.stop();
    await b.stop();
    await server.halt();
    const backup = backupData(server);
    server = await startServer(server.env, { dir: server.dir, port: server.port });

    const again = (c: TestClient) => client(c.name, { syncPluginCode: true, fs: c.fs, vaultId: c.vaultId, auth: (c.engine as any).o.auth });
    const a2 = await again(a);
    const b2 = await again(b);
    a2.fs.userWrite(P + "main.js", "code 2.0.0");
    a2.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version: "2.0.0" }));
    await waitFor(() => version(b2) === "2.0.0" && b2.fs.text(P + "main.js") === "code 2.0.0", "2.0.0 on B");
    await settle(300);
    await a2.stop();
    await b2.stop();
    await server.halt();
    restoreData(server, backup);
    server = await startServer(server.env, { dir: server.dir, port: server.port });

    const b3 = await again(b2);
    await waitFor(() => b3.engine.activity().some((e) => e.kind === "error" && e.message?.includes("refused foo 1.0.0")), "rollback refused");
    expect(version(b3)).toBe("2.0.0");
    expect(b3.fs.text(P + "main.js")).toBe("code 2.0.0");
  });
});

describe("plugin settings", () => {
  it("reports remote data.json writes and keeps per-device keys local", async () => {
    const localKeys = { foo: ["device.id"] };
    const a = await client("A", { localKeys });
    const { h, log } = hooks();
    const b = await client("B", { localKeys, plugins: h });
    a.fs.userWrite(P + "data.json", JSON.stringify({ x: 1, device: { id: "a" } }, null, 2) + "\n");
    await waitFor(() => !!b.fs.text(P + "data.json"), "data.json on B");
    expect(JSON.parse(b.fs.text(P + "data.json")!)).toEqual({ x: 1, device: {} });
    expect(log).toContain("config " + P + "data.json");
    b.fs.userWrite(P + "data.json", JSON.stringify({ x: 1, device: { id: "b" } }, null, 2) + "\n");
    await settle(300);
    a.fs.userWrite(P + "data.json", JSON.stringify({ x: 2, device: { id: "a" } }, null, 2) + "\n");
    await waitFor(() => JSON.parse(b.fs.text(P + "data.json")!).x === 2, "x on B");
    expect(JSON.parse(b.fs.text(P + "data.json")!)).toEqual({ x: 2, device: { id: "b" } });
    expect(JSON.parse(a.fs.text(P + "data.json")!)).toEqual({ x: 2, device: { id: "a" } });
  });
});

describe("helpers", () => {
  it("compares versions", () => {
    expect(cmpVersion("1.10.0", "1.9.3")).toBe(1);
    expect(cmpVersion("1.0.0", "1.0")).toBe(0);
    expect(cmpVersion("0.9.0", "1.0.0")).toBe(-1);
  });

  it("drops and restores key paths", () => {
    const disk = '{\n  "a": 1,\n  "d": {\n    "id": "x"\n  }\n}\n';
    expect(dropKeys(disk, ["d.id"])).toBe('{\n  "a": 1,\n  "d": {}\n}\n');
    expect(keepKeys('{\n  "a": 2,\n  "d": {}\n}\n', disk, ["d.id"])).toBe('{\n  "a": 2,\n  "d": {\n    "id": "x"\n  }\n}\n');
  });
});
