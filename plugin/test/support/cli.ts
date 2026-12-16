import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cliBin, serverBin } from "./binaries";
import { waitFor } from "./client";
import type { Cluster } from "./cluster";

export interface Cli {
  cfg: string;
  folder: string;
  proc: ChildProcess;
  log: () => string;
  run(args: string[]): string;
  write(rel: string, data: string | Uint8Array): void;
  read(rel: string): string | null;
  exists(rel: string): boolean;
  stop(): Promise<void>;
}

/** Pairs or logs in a CLI device, unlocks it with `master` and waits for its first sync. It stops with the cluster. */
export async function startCli(
  cl: Cluster,
  master: Uint8Array,
  method: "device_key" | "oidc" = "device_key",
  seed: Record<string, string> = {},
): Promise<Cli> {
  const server = cl.server;
  const cfg = mkdtempSync(join(tmpdir(), "obsink-cli-cfg-"));
  const folder = mkdtempSync(join(tmpdir(), "obsink-cli-vault-"));
  const env = { ...process.env, OBSINK_NO_KEYRING: "1", RUST_LOG: "obsink=info" };
  if (method === "oidc") {
    execFileSync(cliBin, ["--config-dir", cfg, "login", "--server", server.url, "--name", "cli"], {
      env,
      stdio: "ignore",
    });
  } else {
    const code = execFileSync(serverBin, ["pairing-code"], { env: { ...process.env, OBSINK_DATA: server.dir } })
      .toString()
      .trim();
    execFileSync(cliBin, ["--config-dir", cfg, "pair", "--server", server.url, "--code", code, "--name", "cli"], {
      env,
      stdio: "ignore",
    });
  }
  writeFileSync(join(cfg, "master.key"), Buffer.from(master).toString("hex"), { mode: 0o600 });
  for (const [rel, data] of Object.entries(seed)) {
    mkdirSync(dirname(join(folder, rel)), { recursive: true });
    writeFileSync(join(folder, rel), data);
  }
  const proc = spawn(cliBin, ["--config-dir", cfg, "sync", folder, "--yes"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  proc.stderr!.on("data", (d) => (log += d.toString()));
  await waitFor(() => log.includes("initial sync done"), "cli initial sync");
  const cli: Cli = {
    cfg,
    folder,
    proc,
    log: () => log,
    run: (args) =>
      execFileSync(cliBin, ["--config-dir", cfg, ...args], {
        env: { ...process.env, OBSINK_NO_KEYRING: "1" },
      }).toString(),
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
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
      rmSync(cfg, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    },
  };
  cl.onCleanup(() => cli.stop());
  return cli;
}
