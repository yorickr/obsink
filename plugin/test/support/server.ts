import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { serverBin } from "./binaries";

export interface TestServer {
  url: string;
  port: number;
  proc: ChildProcess;
  dir: string;
  code: string;
  env: Record<string, string>;
  stop(): void;
  halt(signal?: NodeJS.Signals): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
  });
}

/** Another test file can take a free port before the server binds it, so a start with a new port is tried again. */
export async function startServer(
  env: Record<string, string> = {},
  at: { dir?: string; port?: number } = {},
): Promise<TestServer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await spawnServer(env, at);
    } catch (e) {
      if (at.port !== undefined || attempt === 5) throw e;
    }
  }
}

async function spawnServer(env: Record<string, string>, at: { dir?: string; port?: number }): Promise<TestServer> {
  const dir = at.dir ?? mkdtempSync(join(tmpdir(), "obsink-test-"));
  const port = at.port ?? (await freePort());
  const proc = spawn(serverBin, [], {
    env: { ...process.env, OBSINK_DATA: dir, OBSINK_BIND: `127.0.0.1:${port}`, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const code = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d.toString();
      const m = /pairing code[^:]*: ([A-Z0-9-]+)/.exec(buf);
      if (buf.includes("listening")) resolve(m?.[1] ?? "");
    });
    proc.on("exit", () => reject(new Error("server exited")));
  });
  const exited = new Promise<void>((resolve) =>
    proc.exitCode !== null ? resolve() : proc.once("exit", () => resolve()),
  );
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    proc,
    dir,
    code,
    env,
    stop() {
      proc.kill();
      rmSync(dir, { recursive: true, force: true });
    },
    async halt(signal: NodeJS.Signals = "SIGTERM") {
      proc.kill(signal);
      await exited;
    },
  };
}

/** Starts the server again on the same data folder and the same port. */
export async function restartServer(server: TestServer, env: Record<string, string> = server.env): Promise<TestServer> {
  await server.halt();
  return startServer(env, { dir: server.dir, port: server.port });
}

/** Copies the data folder of a stopped server. */
export function backupData(server: TestServer): string {
  const to = mkdtempSync(join(tmpdir(), "obsink-backup-"));
  cpSync(server.dir, to, { recursive: true });
  return to;
}

/** Replaces the data folder of a stopped server with a backup. */
export function restoreData(server: TestServer, backup: string): void {
  for (const f of readdirSync(server.dir)) rmSync(join(server.dir, f), { recursive: true, force: true });
  cpSync(backup, server.dir, { recursive: true });
}

export function sql(server: TestServer, query: string): string {
  return execFileSync("sqlite3", ["-cmd", ".timeout 5000", join(server.dir, "sync.db"), query])
    .toString()
    .trim();
}

/** Runs `obsink-server restore <backup>` on the stopped server. */
export function restoreCommand(server: TestServer, backup: string): void {
  execFileSync(serverBin, ["restore", backup], { env: { ...process.env, OBSINK_DATA: server.dir } });
}
