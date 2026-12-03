import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startServer, startIssuer, oidcEnv, oidcLogin, makeClient, makeMaster, waitFor, settle, type TestServer, type TestClient, type TestIssuer } from "./harness";

const rootDir = new URL("../../", import.meta.url).pathname;
const targetDir = process.env.CARGO_TARGET_DIR ?? join(rootDir, "target");
const cliBin = process.env.OBSINK_CLI_BIN ?? join(targetDir, "debug/obsink");
const serverBin = process.env.OBSINK_SERVER_BIN ?? join(targetDir, "debug/obsink-server");

function ensureCli(): void {
  if (existsSync(cliBin)) return;
  execFileSync("cargo", ["build", "-p", "obsink"], { cwd: rootDir, stdio: "inherit" });
}

interface Cli {
  cfg: string;
  folder: string;
  proc: ChildProcess;
  log: () => string;
  write(rel: string, data: string | Uint8Array): void;
  read(rel: string): string | null;
  exists(rel: string): boolean;
  stop(): Promise<void>;
}

let server: TestServer;
let master: Uint8Array;
const cleanup: (() => Promise<void> | void)[] = [];

async function startCli(method: "device_key" | "oidc" = "device_key"): Promise<Cli> {
  ensureCli();
  const cfg = mkdtempSync(join(tmpdir(), "obsink-cli-cfg-"));
  const folder = mkdtempSync(join(tmpdir(), "obsink-cli-vault-"));
  const env = { ...process.env, OBSINK_NO_KEYRING: "1", RUST_LOG: "obsink=info" };
  if (method === "oidc") {
    execFileSync(cliBin, ["--config-dir", cfg, "login", "--server", server.url, "--name", "cli"], { env, stdio: "ignore" });
  } else {
    const code = execFileSync(serverBin, ["pairing-code"], { env: { ...process.env, OBSINK_DATA: server.dir } }).toString().trim();
    execFileSync(cliBin, ["--config-dir", cfg, "pair", "--server", server.url, "--code", code, "--name", "cli"], { env, stdio: "ignore" });
  }
  writeFileSync(join(cfg, "master.key"), Buffer.from(master).toString("hex"), { mode: 0o600 });
  const proc = spawn(cliBin, ["--config-dir", cfg, "sync", folder, "--yes"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr!.on("data", (d) => (log += d.toString()));
  await waitFor(() => log.includes("initial sync done"), "cli initial sync", 20000);
  const cli: Cli = {
    cfg,
    folder,
    proc,
    log: () => log,
    write(rel, data) {
      const p = join(folder, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data);
    },
    read(rel) {
      const p = join(folder, rel);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    },
    exists: (rel) => existsSync(join(folder, rel)),
    async stop() {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      rmSync(cfg, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    },
  };
  cleanup.push(() => cli.stop());
  return cli;
}

async function plugin(name: string, oidc = false): Promise<TestClient> {
  const c = await makeClient(server, name, master, oidc ? { auth: await oidcLogin(server, name) } : {});
  cleanup.push(() => c.stop());
  await waitFor(() => c.engine.connected, "plugin connected");
  return c;
}

beforeEach(async () => {
  server = await startServer();
  master = await makeMaster();
});

afterEach(async () => {
  for (const f of cleanup.splice(0)) await Promise.resolve(f()).catch(() => {});
  server.stop();
});

describe("shared audit log between the CLI and the plugin engine", () => {
  it("obsink log shows a conflict that two plugin engines made, and the plugin reads an event the CLI wrote", async () => {
    const cli = await startCli();
    const a = await plugin("A");
    const b = await plugin("B");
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
    await waitFor(async () => (await a.engine.auditLog()).some((e) => e.kind === "conflict"), "conflict logged");
    const env = { ...process.env, OBSINK_NO_KEYRING: "1" };
    const out = execFileSync(cliBin, ["--config-dir", cli.cfg, "log", "--kind", "conflict"], { env }).toString();
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toMatch(/ {2}B {2}conflict {2}same \(conflict B\)\.md/);
    expect(out).toContain("other device A");
    cli.write("cli-note.md", "x");
    await waitFor(() => a.fs.text("cli-note.md") === "x", "note on plugin");
    renameSync(join(cli.folder, "cli-note.md"), join(cli.folder, "cli-moved.md"));
    await waitFor(async () => (await a.engine.auditLog()).some((e) => e.kind === "rename" && e.path === "cli-moved.md"), "CLI rename in the plugin's audit log");
    const rename = (await a.engine.auditLog()).find((e) => e.kind === "rename")!;
    expect(rename.deviceName).toBe("cli");
    expect(rename.message).toBe("from cli-note.md");
  });
});

describe("CLI and the plugin engine", () => {
  it("plugin to CLI: every file type", async () => {
    const cli = await startCli();
    const p = await plugin("plugin");
    const png = Uint8Array.from({ length: 4000 }, (_, i) => (i * 13) % 256);
    p.fs.userWrite("Notes/a.md", "---\ntitle: One\ntags: [a, b]\n---\nhello from plugin\n");
    p.fs.userWrite("c.canvas", '{\n\t"nodes":[\n\t\t{"id":"n1","type":"text","text":"x","x":0,"y":0,"width":5,"height":5}\n\t],\n\t"edges":[]\n}');
    p.fs.userWrite("d.json", '{\n  "a": 1,\n  "b": { "c": [1, 2] }\n}\n');
    p.fs.userWrite("y.yaml", "key: value\n# comment\nother: 2\n");
    p.fs.userWrite("img/p.png", png);
    p.fs.userWrite(".obsidian/app.json", '{"vimMode":true}');
    await waitFor(() => cli.read("Notes/a.md")?.includes("hello from plugin") === true, "note on CLI");
    await waitFor(() => cli.exists("c.canvas") && cli.exists("d.json") && cli.exists("y.yaml") && cli.exists("img/p.png") && cli.exists(".obsidian/app.json"), "all files on CLI");
    expect(JSON.parse(cli.read("c.canvas")!).nodes[0].id).toBe("n1");
    expect(JSON.parse(cli.read("d.json")!)).toEqual({ a: 1, b: { c: [1, 2] } });
    expect(cli.read("y.yaml")).toContain("key: value");
    expect(readFileSync(join(cli.folder, "img/p.png"))).toEqual(Buffer.from(png));
    p.fs.userWrite("Notes/a.md", "---\ntitle: Two\ntags: [a, b]\n---\nhello from plugin\n");
    await waitFor(() => cli.read("Notes/a.md")?.includes("title: Two") === true, "fm edit on CLI");
    p.fs.userRename("Notes/a.md", "Moved/a.md");
    await waitFor(() => cli.exists("Moved/a.md") && !cli.exists("Notes/a.md"), "rename on CLI");
    p.fs.userRemove("d.json");
    await waitFor(() => !cli.exists("d.json"), "delete on CLI");
  });

  it("CLI to plugin: every file type", async () => {
    const cli = await startCli();
    const p = await plugin("plugin");
    cli.write("n.md", "---\ntitle: From CLI\n---\nbody\n");
    cli.write("b.canvas", '{\n\t"nodes":[],\n\t"edges":[]\n}');
    cli.write("j.json", '{"x":1,"y":[1,2]}');
    cli.write("img/q.png", Uint8Array.from({ length: 3000 }, (_, i) => (i * 5) % 256));
    await waitFor(() => p.fs.text("n.md") === "---\ntitle: From CLI\n---\nbody\n", "note on plugin");
    await waitFor(() => p.fs.files.has("b.canvas") && p.fs.files.has("j.json"), "files on plugin");
    expect(JSON.parse(p.fs.text("j.json")!)).toEqual({ x: 1, y: [1, 2] });
    await waitFor(() => p.fs.files.has("img/q.png"), "attachment on plugin");
    expect(p.fs.files.get("img/q.png")!.data.length).toBe(3000);
    cli.write("n.md", "---\ntitle: From CLI\n---\nbody changed\n");
    await waitFor(() => p.fs.text("n.md")?.includes("body changed") === true, "edit on plugin");
    renameSync(join(cli.folder, "n.md"), join(cli.folder, "renamed.md"));
    await waitFor(() => p.fs.files.has("renamed.md") && !p.fs.files.has("n.md"), "rename on plugin");
    rmSync(join(cli.folder, "j.json"));
    await waitFor(() => !p.fs.files.has("j.json"), "delete on plugin");
  });

  it("concurrent text edits merge between CLI and plugin", async () => {
    const cli = await startCli();
    const p = await plugin("plugin");
    p.fs.userWrite("m.md", "the quick fox\n");
    await waitFor(() => cli.read("m.md") === "the quick fox\n", "base on CLI");
    p.engine.pause();
    await waitFor(() => !p.engine.connected, "plugin offline");
    cli.write("m.md", "the quick brown fox\n");
    p.fs.userWrite("m.md", "the quick fox jumps\n");
    await settle(700);
    p.engine.resume();
    await waitFor(() => p.fs.text("m.md") === "the quick brown fox jumps\n" && cli.read("m.md") === "the quick brown fox jumps\n", "merged", 20000);
  });

  it("does not make the plugin and CLI fight over the same file", async () => {
    const cli = await startCli();
    const p = await plugin("plugin");
    p.fs.userWrite("s.md", "---\ntitle: A\ntags: [x, y]\n---\nbody\n");
    await waitFor(() => cli.exists("s.md"), "note on CLI");
    await settle(1500);
    const writes = p.fs.writes.filter((w) => w === "s.md").length;
    await settle(1500);
    expect(p.fs.writes.filter((w) => w === "s.md").length).toBe(writes);
    expect(cli.log()).not.toMatch(/push update/);
  });

  it("syncs with one device of each login method", async () => {
    const issuer: TestIssuer = await startIssuer();
    cleanup.push(() => issuer.stop());
    server.stop();
    server = await startServer(oidcEnv(issuer));
    const cliKey = await startCli("device_key");
    const cliOidc = await startCli("oidc");
    const pKey = await plugin("p-key");
    const pOidc = await plugin("p-oidc", true);
    cliKey.write("k.md", "from cli key\n");
    cliOidc.write("o.md", "from cli oidc\n");
    pKey.fs.userWrite("pk.md", "from plugin key\n");
    pOidc.fs.userWrite("po.md", "from plugin oidc\n");
    const all = ["k.md", "o.md", "pk.md", "po.md"];
    await waitFor(() => all.every((f) => cliKey.exists(f) && cliOidc.exists(f) && pKey.fs.files.has(f) && pOidc.fs.files.has(f)), "every note on every device", 20000);
    expect(pOidc.fs.text("k.md")).toBe("from cli key\n");
    expect(cliKey.read("po.md")).toBe("from plugin oidc\n");
  });
});
