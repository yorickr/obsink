import { describe, expect, it } from "vitest";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { cliBin } from "./support/binaries";
import { waitFor, settle, oidcLogin, indexed, fileId } from "./support/client";
import { sql } from "./support/server";
import { withOidc } from "./support/issuer";
import { useCluster, conflictBetween } from "./support/cluster";
import { startCli } from "./support/cli";

const cl = useCluster();

/** The parsed JSON, or undefined while the file is missing or not complete. */
function json(text: string | null | undefined): any {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

describe("shared audit log between the CLI and the plugin engine", () => {
  it("obsink log shows a conflict that two plugin engines made, and the plugin reads an event the CLI wrote", async () => {
    const cli = await startCli(cl, cl.master);
    const a = await cl.client("A");
    const b = await cl.client("B");
    await conflictBetween(a, b, "same.md");
    await waitFor(async () => (await a.engine.auditLog()).some((e) => e.kind === "conflict"), "conflict logged");
    const out = cli.run(["log", "--kind", "conflict"]);
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toMatch(/ {2}B {2}conflict {2}same \(conflict B\)\.md/);
    expect(out).toContain("other device A");
    cli.write("cli-note.md", "x");
    await waitFor(() => a.fs.text("cli-note.md") === "x", "note on plugin");
    renameSync(join(cli.folder, "cli-note.md"), join(cli.folder, "cli-moved.md"));
    await waitFor(
      async () => (await a.engine.auditLog()).some((e) => e.kind === "rename" && e.path === "cli-moved.md"),
      "CLI rename in the plugin's audit log",
    );
    const rename = (await a.engine.auditLog()).find((e) => e.kind === "rename")!;
    expect(rename.deviceName).toBe("cli");
    expect(rename.message).toBe("from cli-note.md");
  });
});

describe("path conflicts with the CLI", () => {
  it("a local file that a remote rename moves aside is logged as the plugin logs it", async () => {
    const cli = await startCli(cl, cl.master);
    const a = await cl.client("A");
    a.fs.userWrite("x.md", "content of x\n");
    await waitFor(() => cli.read("x.md") === "content of x\n", "x on the CLI");
    const id = fileId(a, "x.md");
    cli.proc.kill("SIGTERM");
    await new Promise((r) => cli.proc.once("exit", r));
    a.fs.userRename("x.md", "y.md");
    await waitFor(() => indexed(a, "y.md"));
    // An ignored file is not registered, so the rename meets a file without a record.
    cli.write(".obsinkignore", "y.md\n");
    cli.write("y.md", "the CLI's own new note\n");
    cli.run(["sync", cli.folder, "--once", "--yes"]);
    const logged = async () => (await a.engine.auditLog()).find((e) => e.kind === "conflict");
    await waitFor(async () => !!(await logged()), "the conflict in the log");
    const entry = (await logged())!;
    expect([entry.doc, entry.other]).toEqual([undefined, id]);
  });

  it("a note whose twin has not pushed yet is not renamed", async () => {
    const cli = await startCli(cl, cl.master);
    const b = await cl.client("B");
    cli.proc.kill("SIGTERM");
    await new Promise((r) => cli.proc.once("exit", r));
    cli.write("same.md", "same text\n");
    (b.engine as any).pushDiff = async () => {};
    b.fs.userWrite("same.md", "same text\n");
    await waitFor(() => indexed(b, "same.md"), "B indexed");
    const run = promisify(execFile)(cliBin, ["--config-dir", cli.cfg, "sync", cli.folder, "--once", "--yes"], {
      env: { ...process.env, OBSINK_NO_KEYRING: "1" },
    });
    await settle(1500);
    delete (b.engine as any).pushDiff;
    for (const id of (b.engine as any).state.dirtyIds())
      await (b.engine as any).pushDiff(await (b.engine as any).loadDoc(id));
    await run;
    expect(cli.run(["log", "--kind", "conflict"]).trim()).toBe("");
    expect(cli.read("same.md")).toBe("same text\n");
    expect(b.fs.text("same.md")).toBe("same text\n");
    expect([...b.fs.files.keys()].filter((p) => p.startsWith("same"))).toEqual(["same.md"]);
  });
});

describe("CLI and the plugin engine", () => {
  it("plugin to CLI: every file type", async () => {
    const cli = await startCli(cl, cl.master);
    const p = await cl.client("plugin");
    const png = Uint8Array.from({ length: 4000 }, (_, i) => (i * 13) % 256);
    p.fs.userWrite("Notes/a.md", "---\ntitle: One\ntags: [a, b]\n---\nhello from plugin\n");
    p.fs.userWrite(
      "c.canvas",
      '{\n\t"nodes":[\n\t\t{"id":"n1","type":"text","text":"x","x":0,"y":0,"width":5,"height":5}\n\t],\n\t"edges":[]\n}',
    );
    p.fs.userWrite("d.json", '{\n  "a": 1,\n  "b": { "c": [1, 2] }\n}\n');
    p.fs.userWrite("y.yaml", "key: value\n# comment\nother: 2\n");
    p.fs.userWrite("img/p.png", png);
    p.fs.userWrite(".obsidian/app.json", '{"vimMode":true}');
    await waitFor(() => cli.read("Notes/a.md")?.includes("hello from plugin") === true, "note on CLI");
    await waitFor(() => json(cli.read("c.canvas"))?.nodes?.[0]?.id === "n1", "canvas on CLI");
    await waitFor(() => isDeepStrictEqual(json(cli.read("d.json")), { a: 1, b: { c: [1, 2] } }), "json on CLI");
    await waitFor(() => cli.read("y.yaml")?.includes("key: value") === true, "yaml on CLI");
    await waitFor(
      () => cli.exists("img/p.png") && readFileSync(join(cli.folder, "img/p.png")).equals(png),
      "attachment on CLI",
    );
    await waitFor(() => json(cli.read(".obsidian/app.json"))?.vimMode === true, "config on CLI");
    p.fs.userWrite("Notes/a.md", "---\ntitle: Two\ntags: [a, b]\n---\nhello from plugin\n");
    await waitFor(() => cli.read("Notes/a.md")?.includes("title: Two") === true, "fm edit on CLI");
    p.fs.userRename("Notes/a.md", "Moved/a.md");
    await waitFor(() => cli.exists("Moved/a.md") && !cli.exists("Notes/a.md"), "rename on CLI");
    p.fs.userRemove("d.json");
    await waitFor(() => !cli.exists("d.json"), "delete on CLI");
  });

  it("CLI to plugin: every file type", async () => {
    const cli = await startCli(cl, cl.master);
    const p = await cl.client("plugin");
    cli.write("n.md", "---\ntitle: From CLI\n---\nbody\n");
    cli.write("b.canvas", '{\n\t"nodes":[],\n\t"edges":[]\n}');
    cli.write("j.json", '{"x":1,"y":[1,2]}');
    cli.write(
      "img/q.png",
      Uint8Array.from({ length: 3000 }, (_, i) => (i * 5) % 256),
    );
    await waitFor(() => p.fs.text("n.md") === "---\ntitle: From CLI\n---\nbody\n", "note on plugin");
    await waitFor(() => json(p.fs.text("b.canvas")) !== undefined, "canvas on plugin");
    await waitFor(() => isDeepStrictEqual(json(p.fs.text("j.json")), { x: 1, y: [1, 2] }), "json on plugin");
    await waitFor(() => p.fs.files.has("img/q.png"), "attachment on plugin");
    expect(p.fs.files.get("img/q.png")!.data.length).toBe(3000);
    cli.write("n.md", "---\ntitle: From CLI\n---\nbody changed\n");
    await waitFor(() => p.fs.text("n.md")?.includes("body changed") === true, "edit on plugin");
    renameSync(join(cli.folder, "n.md"), join(cli.folder, "renamed.md"));
    await waitFor(() => p.fs.files.has("renamed.md") && !p.fs.files.has("n.md"), "rename on plugin");
    rmSync(join(cli.folder, "j.json"));
    await waitFor(() => !p.fs.files.has("j.json"), "delete on plugin");
    await waitFor(
      async () =>
        (await p.engine.auditLog()).some((e) => e.kind === "delete" && e.path === "j.json" && e.origin === "local"),
      "local delete from the CLI in the log",
    );
  });

  it("an old copy of a note deleted by the plugin is kept and not uploaded when a CLI with no state syncs it without a terminal", async () => {
    const p = await cl.client("plugin");
    p.fs.userWrite("gone.md", "old text\n");
    await waitFor(() => indexed(p, "gone.md"), "indexed");
    await settle(400);
    p.fs.userRemove("gone.md");
    await waitFor(
      () => sql(cl.server, "select count(*) from files where deleted = 1") === "1",
      "deleted on the server",
    );
    const cli = await startCli(cl, cl.master, "device_key", { "gone.md": "old text\n" });
    await settle(500);
    expect(cli.exists("gone.md")).toBe(true);
    expect(p.fs.files.has("gone.md")).toBe(false);
    expect(sql(cl.server, "select count(*) from files")).toBe("1");
  });

  it("concurrent text edits merge between CLI and plugin", async () => {
    const cli = await startCli(cl, cl.master);
    const p = await cl.client("plugin");
    p.fs.userWrite("m.md", "the quick fox\n");
    await waitFor(() => cli.read("m.md") === "the quick fox\n", "base on CLI");
    p.engine.pause();
    await waitFor(() => !p.engine.connected, "plugin offline");
    cli.write("m.md", "the quick brown fox\n");
    p.fs.userWrite("m.md", "the quick fox jumps\n");
    await settle(700);
    p.engine.resume();
    await waitFor(
      () => p.fs.text("m.md") === "the quick brown fox jumps\n" && cli.read("m.md") === "the quick brown fox jumps\n",
      "merged",
    );
  });

  it("does not make the plugin and CLI fight over the same file", async () => {
    const cli = await startCli(cl, cl.master);
    const p = await cl.client("plugin");
    p.fs.userWrite("s.md", "---\ntitle: A\ntags: [x, y]\n---\nbody\n");
    await waitFor(() => cli.read("s.md")?.includes("body") === true, "note on CLI");
    await settle(1500);
    const writes = p.fs.writes.filter((w) => w === "s.md").length;
    await settle(1500);
    expect(p.fs.writes.filter((w) => w === "s.md").length).toBe(writes);
    expect(cli.log()).not.toMatch(/push update/);
  });

  it("syncs with one device of each login method", async () => {
    const { issuer, env } = await withOidc();
    cl.onCleanup(() => issuer.stop());
    await cl.replaceServer(env);
    const cliKey = await startCli(cl, cl.master, "device_key");
    const cliOidc = await startCli(cl, cl.master, "oidc");
    const pKey = await cl.client("p-key");
    const pOidc = await cl.client("p-oidc", { auth: await oidcLogin(cl.server, "p-oidc") });
    cliKey.write("k.md", "from cli key\n");
    cliOidc.write("o.md", "from cli oidc\n");
    pKey.fs.userWrite("pk.md", "from plugin key\n");
    pOidc.fs.userWrite("po.md", "from plugin oidc\n");
    const all = ["k.md", "o.md", "pk.md", "po.md"];
    await waitFor(
      () => all.every((f) => cliKey.read(f) && cliOidc.read(f) && pKey.fs.text(f) && pOidc.fs.text(f)),
      "every note on every device",
    );
    expect(pOidc.fs.text("k.md")).toBe("from cli key\n");
    expect(cliKey.read("po.md")).toBe("from plugin oidc\n");
  });
});
