import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import sodium from "libsodium-wrappers-sumo";
import { SyncEngine, type Status } from "../src/engine";
import { SodiumCodec } from "../src/crypto";
import { Api, fetchHttp } from "../src/http";
import { KV } from "../src/store";
import type { VaultFS } from "../src/fs";
import type { Codec } from "../src/codec";

export interface TestServer {
  url: string;
  proc: ChildProcess;
  dir: string;
  code: string;
  stop(): void;
}

const serverDir = new URL("../../server/", import.meta.url).pathname;
const bin = process.env.OBSYNC_SERVER_BIN ?? join(serverDir, "target/debug/obsync-server");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
  });
}

export function ensureServerBinary(): void {
  if (existsSync(bin)) return;
  try {
    execFileSync("cargo", ["build"], { cwd: serverDir, stdio: "inherit" });
  } catch {
    execFileSync("mise", ["exec", "--", "cargo", "build"], { cwd: serverDir, stdio: "inherit" });
  }
}

export async function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  ensureServerBinary();
  const dir = mkdtempSync(join(tmpdir(), "obsync-test-"));
  const port = await freePort();
  const proc = spawn(bin, [], { env: { ...process.env, OBSYNC_DATA: dir, OBSYNC_BIND: `127.0.0.1:${port}`, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  const code = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d.toString();
      const m = /pairing code[^:]*: ([A-Z0-9-]+)/.exec(buf);
      if (m && buf.includes("listening")) resolve(m[1]);
    });
    proc.on("exit", () => reject(new Error("server exited")));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    proc,
    dir,
    code,
    stop() {
      proc.kill();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export class FakeFS implements VaultFS {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private clock = 1;
  private listener: { modified(p: string): void; deleted(p: string): void; renamed(a: string, b: string): void } | null = null;
  writes: string[] = [];

  attach(l: FakeFS["listener"]): void {
    this.listener = l;
  }

  private emit(fn: () => void): void {
    setTimeout(fn, 0);
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async stat(p: string) {
    const f = this.files.get(p);
    return f ? { mtime: f.mtime, size: f.data.length } : null;
  }

  async read(p: string): Promise<string> {
    const f = this.files.get(p);
    if (!f) throw new Error("ENOENT " + p);
    return new TextDecoder().decode(f.data);
  }

  async readBinary(p: string): Promise<Uint8Array> {
    const f = this.files.get(p);
    if (!f) throw new Error("ENOENT " + p);
    return f.data.slice();
  }

  async write(p: string, c: string): Promise<void> {
    this.writes.push(p);
    this.put(p, new TextEncoder().encode(c));
  }

  async writeBinary(p: string, d: Uint8Array): Promise<void> {
    this.writes.push(p);
    this.put(p, d.slice());
  }

  private put(p: string, data: Uint8Array): void {
    this.files.set(p, { data, mtime: this.clock++ });
    this.emit(() => this.listener?.modified(p));
  }

  async rename(a: string, b: string): Promise<void> {
    const f = this.files.get(a);
    if (!f) throw new Error("ENOENT " + a);
    this.files.delete(a);
    this.files.set(b, f);
    this.emit(() => this.listener?.renamed(a, b));
  }

  async remove(p: string): Promise<void> {
    this.files.delete(p);
    this.emit(() => this.listener?.deleted(p));
  }

  text(p: string): string | undefined {
    const f = this.files.get(p);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }

  userWrite(p: string, c: string | Uint8Array): void {
    this.put(p, typeof c === "string" ? new TextEncoder().encode(c) : c);
  }

  userRename(a: string, b: string): void {
    void this.rename(a, b);
  }

  userRemove(p: string): void {
    void this.remove(p);
  }
}

export interface TestClient {
  name: string;
  engine: SyncEngine;
  fs: FakeFS;
  kv: KV;
  statuses: Status[];
  vaultId: string;
  stop(): Promise<void>;
}

let counter = 0;

export async function pair(server: TestServer, name: string): Promise<string> {
  const code = execFileSync(bin, ["pairing-code"], { env: { ...process.env, OBSYNC_DATA: server.dir } }).toString().trim();
  return (await new Api(fetchHttp, server.url, null).pair(code, name)).token;
}

export async function makeMaster(): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.randombytes_buf(32);
}

export interface ClientOptions {
  fs?: FakeFS;
  vaultId?: string;
  token?: string;
  syncPluginCode?: boolean;
  pinned?: Record<string, string>;
  compactAfter?: number;
  codec?: Codec;
  start?: boolean;
}

export async function makeClient(server: TestServer, name: string, master: Uint8Array, o: ClientOptions = {}): Promise<TestClient> {
  const token = o.token ?? (await pair(server, name));
  const vaultId = o.vaultId ?? `t${Date.now()}-${++counter}-${name}`;
  const fs = o.fs ?? new FakeFS();
  const kv = await KV.open(`kv-${vaultId}`);
  const codec = o.codec ?? (await SodiumCodec.create(master));
  const statuses: Status[] = [];
  const engine = new SyncEngine({
    fs,
    kv,
    codec,
    http: fetchHttp,
    baseUrl: server.url,
    token,
    deviceName: name,
    vaultId,
    settings: () => ({ syncPluginCode: o.syncPluginCode ?? false, pinnedPlugins: o.pinned ?? {} }),
    onStatus: (s) => statuses.push(s),
    quietMs: 20,
    evictMs: 60000,
    compactAfter: o.compactAfter,
    log: process.env.OBSYNC_DEBUG ? (...a) => console.log(`[${name}]`, ...a) : undefined,
  });
  fs.attach({
    modified: (p) => engine.notifyModified(p),
    deleted: (p) => engine.notifyDeleted(p),
    renamed: (a, b) => engine.notifyRenamed(a, b),
  });
  if (o.start !== false) await engine.start();
  return {
    name,
    engine,
    fs,
    kv,
    statuses,
    vaultId,
    async stop() {
      await engine.stop();
      kv.close();
    },
  };
}

export async function waitFor(fn: () => boolean | Promise<boolean>, what = "condition", ms = 8000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > ms) throw new Error("timeout waiting for " + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function settle(ms = 300): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}
