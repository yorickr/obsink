import { describe, expect, it } from "vitest";
import { FakeFS } from "./support/fs";
import { backupData, restoreData, sql } from "./support/server";
import { waitFor, settle, type ClientOptions, type TestClient } from "./support/client";
import { useCluster, clashBetween } from "./support/cluster";
import { CONFIG_DIR, enabledPluginsPath, sharedPluginsPath, type PluginOverride } from "../src/classify";
import { cmpVersion, type PluginHooks } from "../src/engine";

const cl = useCluster();
const ENABLED_PLUGINS = enabledPluginsPath(CONFIG_DIR);
const SHARED_PLUGINS = sharedPluginsPath(CONFIG_DIR);
const P = ".obsidian/plugins/foo/";

function hooks() {
  const log: string[] = [];
  const h: PluginHooks = {
    removing: async (id) => void log.push("removing " + id),
    bundleWritten: (id, info) => void log.push(`bundle ${id} ${info?.version ?? "-"} ${info?.from ?? "-"}`),
    configWritten: (path) => void log.push("config " + path),
    sharedChanged: () => void log.push("shared"),
    caughtUp: () => {},
  };
  return { h, log };
}

/** Writes the files of plugin `id`. It stays off in Obsidian's Community plugins tab. */
function writePlugin(c: TestClient, version: string, code = "code " + version, id = "foo"): void {
  const dir = `.obsidian/plugins/${id}/`;
  c.fs.userWrite(dir + "main.js", code);
  c.fs.userWrite(dir + "styles.css", ".x{}");
  c.fs.userWrite(dir + "lib/x.wasm", new Uint8Array([0, 97, 115, 109]));
  c.fs.userWrite(dir + "manifest.json", JSON.stringify({ id, version }));
}

/** Installs plugin `id` and turns it on in Obsidian's Community plugins tab. */
function install(c: TestClient, version: string, code = "code " + version, id = "foo"): void {
  writePlugin(c, version, code, id);
  const on = enabled(c);
  if (!on.includes(id)) c.fs.userWrite(ENABLED_PLUGINS, JSON.stringify([...on, id]));
}

/** A FakeFS with plugin `foo` installed but not turned on. */
function installedFs(version: string, code = "code " + version): FakeFS {
  const fs = new FakeFS();
  fs.userWrite(P + "main.js", code);
  fs.userWrite(P + "styles.css", ".x{}");
  fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version }));
  return fs;
}

const enabled = (c: TestClient): string[] => JSON.parse(c.fs.text(ENABLED_PLUGINS) ?? "[]");
const shared = (c: TestClient): string[] => [...c.engine.bundles.sharedPlugins()].sort();
/** What `PluginReloader.syncEnabled` runs: the plugin is installed and runs here. */
const runs = (c: TestClient, id: string): boolean =>
  c.fs.files.has(`.obsidian/plugins/${id}/manifest.json`) && (c.engine as any).o.settings().pluginRuns(id);

const version = (c: TestClient) =>
  c.fs.text(P + "manifest.json") ? JSON.parse(c.fs.text(P + "manifest.json")!).version : null;

describe("plugin bundles", () => {
  it("does not send or apply plugin files when the toggle is off", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B");
    b.fs.userWrite(P + "main.js", "local on B");
    install(a, "1.0.0");
    await waitFor(
      () => a.engine.summary().unsynced === 0 && !!a.engine.recByPath(P + "manifest.json")?.rev,
      "A indexed",
    );
    await settle(600);
    expect(b.fs.text(P + "main.js")).toBe("local on B");
    expect(b.fs.files.has(P + "manifest.json")).toBe(false);
    a.fs.userRemove(P + "main.js");
    await settle(600);
    expect(b.fs.text(P + "main.js")).toBe("local on B");
  });

  it("writes the other files before manifest.json and reports the version and the sender", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const { h, log } = hooks();
    const b = await cl.client("B", { syncPluginCode: true, plugins: h });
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
    const a = await cl.client("A", { syncPluginCode: true });
    const { h, log } = hooks();
    const b = await cl.client("B", { syncPluginCode: true, plugins: h });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "bundle on B");
    for (const f of ["main.js", "styles.css", "lib/x.wasm", "manifest.json"]) a.fs.userRemove(P + f);
    await waitFor(() => ![...b.fs.files.keys()].some((p) => p.startsWith(P)), "folder gone on B");
    expect(log).toContain("removing foo");
  });

  it("deletes a plugin with its data.json on all devices", async () => {
    const { h: ha, log: la } = hooks();
    const a = await cl.client("A", { syncPluginCode: true, plugins: ha });
    const { h: hb, log: lb } = hooks();
    const b = await cl.client("B", { syncPluginCode: true, plugins: hb });
    install(a, "1.0.0");
    a.fs.userWrite(P + "data.json", JSON.stringify({ x: 1 }));
    await waitFor(() => version(b) === "1.0.0" && !!b.fs.text(P + "data.json"), "plugin on B");
    await a.engine.bundles.deletePlugin("foo");
    expect(la).toContain("removing foo");
    expect([...a.fs.files.keys()].filter((p) => p.startsWith(P))).toEqual([]);
    await waitFor(() => ![...b.fs.files.keys()].some((p) => p.startsWith(P)), "plugin gone on B");
    expect(lb).toContain("removing foo");
    expect(a.engine.bundles.remotePlugins()).toEqual([]);
  });

  it("deletes a plugin on a device where it is off", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "plugin on B");
    await a.engine.bundles.setSharedPlugins([]);
    await waitFor(() => shared(b).length === 0, "foo off on B");
    await a.engine.bundles.deletePlugin("foo");
    await waitFor(() => ![...b.fs.files.keys()].some((p) => p.startsWith(P)), "plugin gone on B");
    await b.engine.scan();
    await settle(300);
    expect(a.engine.bundles.remotePlugins()).toEqual([]);
  });

  it("keeps a plugin that is always off out of sync on one device", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const pluginOverrides: Record<string, PluginOverride> = {};
    const b = await cl.client("B", { syncPluginCode: true, pluginOverrides });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "1.0.0 on B");
    pluginOverrides.foo = "off";

    a.fs.userWrite(P + "main.js", "code 1.1.0");
    a.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version: "1.1.0" }));
    await waitFor(
      () => !!a.engine.recByPath(P + "manifest.json")?.rev && a.engine.summary().unsynced === 0,
      "1.1.0 indexed",
    );
    await settle(600);
    expect(version(b)).toBe("1.0.0");
    expect(b.engine.bundles.remotePlugins()).toEqual(["foo"]);

    for (const f of ["main.js", "styles.css", "lib/x.wasm", "manifest.json"]) b.fs.userRemove(P + f);
    await settle(600);
    await b.engine.scan();
    await settle(300);
    expect(version(a)).toBe("1.1.0");
    expect(a.engine.recByPath(P + "manifest.json")?.deleted).toBe(false);

    delete pluginOverrides.foo;
    await b.engine.bundles.pluginToggled(["foo"]);
    await waitFor(() => version(b) === "1.1.0", "1.1.0 on B");
    expect(b.fs.text(P + "main.js")).toBe("code 1.1.0");
    expect(b.fs.text(P + "styles.css")).toBe(".x{}");
    await settle(300);
    expect(version(a)).toBe("1.1.0");
  });

  it("does not upload a plugin whose manifest.json does not parse", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true });
    a.fs.userWrite(P + "main.js", "code");
    a.fs.userWrite(P + "manifest.json", "{ half");
    await settle(800);
    expect(a.engine.recByPath(P + "main.js")?.rev ?? 0).toBe(0);
    expect(b.fs.files.has(P + "main.js")).toBe(false);
  });

  it("refuses an older bundle that a restored server serves", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "1.0.0 on B");
    await settle(300);
    await a.stop();
    await b.stop();
    await cl.server.halt();
    const backup = backupData(cl.server);
    await cl.restart();

    const again = (c: TestClient) =>
      cl.client(c.name, { syncPluginCode: true, fs: c.fs, vaultId: c.vaultId, auth: (c.engine as any).o.auth });
    const a2 = await again(a);
    const b2 = await again(b);
    a2.fs.userWrite(P + "main.js", "code 2.0.0");
    a2.fs.userWrite(P + "manifest.json", JSON.stringify({ id: "foo", version: "2.0.0" }));
    await waitFor(() => version(b2) === "2.0.0" && b2.fs.text(P + "main.js") === "code 2.0.0", "2.0.0 on B");
    await settle(300);
    await a2.stop();
    await b2.stop();
    await cl.server.halt();
    restoreData(cl.server, backup);
    await cl.restart();

    const b3 = await again(b2);
    await waitFor(
      () => b3.engine.activity().some((e) => e.kind === "error" && e.message?.includes("refused foo 1.0.0")),
      "rollback refused",
    );
    expect(version(b3)).toBe("2.0.0");
    expect(b3.fs.text(P + "main.js")).toBe("code 2.0.0");
  });
});

describe("shared plugin list", () => {
  it("installs the shared plugins when plugin sync turns on, and only those", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const ob: ClientOptions = {};
    const b = await cl.client("B", ob);
    install(a, "1.0.0");
    install(a, "2.0.0", "bar code", "bar");
    await waitFor(
      () => shared(a).join() === "bar,foo" && a.engine.bundles.remotePlugins().length === 2,
      "both indexed",
    );
    await a.engine.bundles.setSharedPlugins(["foo"]);
    await waitFor(() => shared(b).join() === "foo", "shared list on B");
    await settle(300);
    expect(b.fs.files.has(P + "manifest.json")).toBe(false);

    ob.syncPluginCode = true;
    await b.engine.bundles.ensureSharedPlugins();
    await b.engine.bundles.pluginToggled(b.engine.bundles.remotePlugins());
    await waitFor(() => version(b) === "1.0.0", "foo on B");
    expect(runs(b, "foo")).toBe(true);
    await settle(400);
    expect([...b.fs.files.keys()].some((p) => p.startsWith(".obsidian/plugins/bar/"))).toBe(false);
    expect(shared(b)).toEqual(["foo"]);
  });

  it("does not download or run a plugin that is always off here, and keeps it shared", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true, pluginOverrides: { foo: "off" } });
    install(a, "1.0.0");
    await waitFor(
      () => shared(b).join() === "foo" && b.engine.bundles.remotePlugins().includes("foo"),
      "foo shared on B",
    );
    await settle(600);
    expect(b.fs.files.has(P + "manifest.json")).toBe(false);
    expect(runs(b, "foo")).toBe(false);
    expect(shared(a)).toEqual(["foo"]);
  });

  it("downloads and runs a plugin that is always on here without a change to the shared list", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true, pluginOverrides: { foo: "on" } });
    writePlugin(a, "1.0.0");
    await waitFor(
      () => !!a.engine.recByPath(P + "manifest.json")?.rev && a.engine.summary().unsynced === 0,
      "foo uploaded",
    );
    await waitFor(() => version(b) === "1.0.0", "foo on B");
    expect(runs(b, "foo")).toBe(true);
    b.fs.userWrite(ENABLED_PLUGINS, JSON.stringify(["obsink"]));
    await settle(400);
    expect(shared(a)).toEqual([]);
    expect(shared(b)).toEqual([]);
  });

  it("moves a plugin that is turned off in Obsidian out of the shared list", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const { h, log } = hooks();
    const b = await cl.client("B", { syncPluginCode: true, plugins: h });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0" && runs(b, "foo"), "foo runs on B");

    await a.engine.bundles.writeEnabled(["obsink"]);
    await settle(400);
    expect(shared(a)).toEqual(["foo"]);

    a.fs.userWrite(ENABLED_PLUGINS, JSON.stringify(["obsink", "foo"]));
    await settle(200);
    a.fs.userWrite(ENABLED_PLUGINS, JSON.stringify(["obsink"]));
    await waitFor(() => shared(a).length === 0, "foo out of the shared list on A");
    await waitFor(() => !runs(b, "foo") && log.includes("shared"), "foo stops on B");
    expect(version(b)).toBe("1.0.0");
  });

  it("keeps community-plugins.json off the server", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true });
    install(a, "1.0.0");
    await waitFor(() => version(b) === "1.0.0", "foo on B");
    await settle(300);
    expect(a.engine.recByPath(ENABLED_PLUGINS)).toBeUndefined();
    expect(b.engine.recByPath(ENABLED_PLUGINS)).toBeUndefined();
    expect(b.fs.files.has(ENABLED_PLUGINS)).toBe(false);
    const pk = (key: string) =>
      sql(cl.server, `SELECT COUNT(*) FROM files WHERE path_key = '${(a.engine as any).o.codec.pathKey(key)}'`);
    expect(pk(SHARED_PLUGINS)).toBe("1");
    expect(pk(ENABLED_PLUGINS)).toBe("0");
  });

  it("keeps the IDs of both devices when each one creates the shared list", async () => {
    const [a, b] = await cl.pairOf();
    await clashBetween(a, b, SHARED_PLUGINS, '["foo"]', '["bar"]');
    const ids = (c: TestClient) => (JSON.parse(c.fs.text(SHARED_PLUGINS)!) as string[]).sort().join();
    await waitFor(() => ids(a) === "bar,foo" && ids(b) === "bar,foo", "both IDs on both devices");
  });

  it("keeps an ID that arrives while a device adopts the shared list", async () => {
    const [a, b] = await cl.pairOf();
    const engine = b.engine as any;
    const merge = engine.mergeIntoDisk.bind(engine);
    engine.mergeIntoDisk = async (rec: unknown) => {
      await merge(rec);
      a.fs.userWrite(SHARED_PLUGINS, '["foo"]');
      const doc = () => engine.docs.get((rec as { file: string }).file)?.ydoc;
      await waitFor(() => JSON.stringify(doc()?.toJSON()).includes("foo"), "foo in the doc of B");
    };
    await clashBetween(a, b, SHARED_PLUGINS, "[]", "[]");
    await settle(1500);
    expect(shared(a)).toEqual(["foo"]);
    expect(shared(b)).toEqual(["foo"]);
  });

  it("creates the shared list from community-plugins.json on the first start", async () => {
    const fs = new FakeFS();
    fs.userWrite(ENABLED_PLUGINS, JSON.stringify(["obsink", "foo", "bar"]));
    const a = await cl.client("A", { syncPluginCode: true, fs });
    await waitFor(() => shared(a).join() === "bar,foo", "shared list on A");
    expect(JSON.parse(a.fs.text(SHARED_PLUGINS)!)).toEqual(["bar", "foo"]);
    const b = await cl.client("B", { syncPluginCode: true });
    await waitFor(() => shared(b).join() === "bar,foo", "shared list on B");
    expect(b.fs.files.has(ENABLED_PLUGINS)).toBe(false);
  });
});

describe("upload of installed plugins", () => {
  it("uploads a plugin that does not run here, and the other device does not install it", async () => {
    const a = await cl.client("A", { syncPluginCode: true });
    const b = await cl.client("B", { syncPluginCode: true, fs: installedFs("1.0.0") });
    await waitFor(() => a.engine.bundles.remotePlugins().includes("foo"), "foo listed on A");
    await waitFor(() => b.engine.summary().unsynced === 0, "B synced");
    await settle(600);
    expect(shared(a)).toEqual([]);
    expect([...a.fs.files.keys()].some((p) => p.startsWith(P))).toBe(false);
    expect([...b.fs.files.keys()].filter((p) => p.startsWith(P)).sort()).toEqual([
      P + "main.js",
      P + "manifest.json",
      P + "styles.css",
    ]);
  });

  async function serverAt2(): Promise<{ a: TestClient; rev: number }> {
    const a = await cl.client("A", { syncPluginCode: true });
    install(a, "2.0.0");
    await waitFor(
      () => !!a.engine.recByPath(P + "manifest.json")?.rev && a.engine.summary().unsynced === 0,
      "2.0.0 indexed",
    );
    return { a, rev: a.engine.recByPath(P + "manifest.json")!.rev };
  }

  it("does not upload an older version", async () => {
    const { a, rev } = await serverAt2();
    const b = await cl.client("B", { syncPluginCode: true, pluginOverrides: { foo: "off" }, fs: installedFs("1.0.0") });
    await waitFor(() => b.engine.bundles.remotePlugins().includes("foo"), "foo listed on B");
    await settle(800);
    expect(a.engine.recByPath(P + "manifest.json")!.rev).toBe(rev);
    expect(version(a)).toBe("2.0.0");
    expect(version(b)).toBe("1.0.0");
  });

  it("uploads a newer version, manifest.json last, and the other device installs it", async () => {
    const { a } = await serverAt2();
    a.fs.writes.length = 0;
    const b = await cl.client("B", { syncPluginCode: true, pluginOverrides: { foo: "off" }, fs: installedFs("3.0.0") });
    await waitFor(() => version(a) === "3.0.0", "3.0.0 on A");
    expect(a.fs.text(P + "main.js")).toBe("code 3.0.0");
    const w = a.fs.writes.filter((p) => p.startsWith(P));
    expect(w[w.length - 1]).toBe(P + "manifest.json");
    expect(version(b)).toBe("3.0.0");
  });

  it("does not upload the same version with other bytes", async () => {
    const { a, rev } = await serverAt2();
    const mainRev = a.engine.recByPath(P + "main.js")!.rev;
    const b = await cl.client("B", {
      syncPluginCode: true,
      pluginOverrides: { foo: "off" },
      fs: installedFs("2.0.0", "changed"),
    });
    await waitFor(() => b.engine.bundles.remotePlugins().includes("foo"), "foo listed on B");
    b.fs.userWrite(P + "main.js", "changed again");
    await settle(800);
    expect(a.engine.recByPath(P + "main.js")!.rev).toBe(mainRev);
    expect(a.engine.recByPath(P + "manifest.json")!.rev).toBe(rev);
    expect(a.fs.text(P + "main.js")).toBe("code 2.0.0");
  });
});

describe("plugin settings", () => {
  it("reports remote data.json writes", async () => {
    const a = await cl.client("A");
    const { h, log } = hooks();
    const b = await cl.client("B", { plugins: h });
    a.fs.userWrite(P + "data.json", JSON.stringify({ x: 1 }, null, 2) + "\n");
    await waitFor(() => !!b.fs.text(P + "data.json"), "data.json on B");
    expect(JSON.parse(b.fs.text(P + "data.json")!)).toEqual({ x: 1 });
    expect(log).toContain("config " + P + "data.json");
  });
});

describe("helpers", () => {
  it("compares versions", () => {
    expect(cmpVersion("1.10.0", "1.9.3")).toBe(1);
    expect(cmpVersion("1.0.0", "1.0")).toBe(0);
    expect(cmpVersion("0.9.0", "1.0.0")).toBe(-1);
  });
});
