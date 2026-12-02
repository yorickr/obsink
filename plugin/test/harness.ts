import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import sodium from "libsodium-wrappers-sumo";
import { SyncEngine, type Status } from "../src/engine";
import { SodiumCodec } from "../src/crypto";
import { fetchHttp } from "../src/http";
import { DeviceKeyAuth, OidcAuth, finishCodeLogin, getAuthConfig, pairDevice, startCodeLogin, type Auth } from "../src/auth";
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

const issuerBin = join(serverDir, "target/debug/examples/mock_issuer");

export function ensureServerBinary(): void {
  if (existsSync(bin) && existsSync(issuerBin)) return;
  try {
    execFileSync("cargo", ["build", "--bins", "--examples"], { cwd: serverDir, stdio: "inherit" });
  } catch {
    execFileSync("mise", ["exec", "--", "cargo", "build", "--bins", "--examples"], { cwd: serverDir, stdio: "inherit" });
  }
}

export interface TestIssuer {
  url: string;
  stop(): void;
}

/** Starts the mock OpenID Connect issuer from `server/examples/mock_issuer.rs`. */
export async function startIssuer(): Promise<TestIssuer> {
  ensureServerBinary();
  const proc = spawn(issuerBin, [], { stdio: ["ignore", "pipe", "inherit"] });
  const url = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d.toString();
      const m = /issuer (\S+)\n/.exec(buf);
      if (m) resolve(m[1]);
    });
    proc.on("exit", () => reject(new Error("issuer exited")));
  });
  return { url, stop: () => proc.kill() };
}

export function oidcEnv(issuer: TestIssuer): Record<string, string> {
  return { OBSYNC_OIDC_ISSUER: issuer.url, OBSYNC_OIDC_CLIENT_ID: "obsync", OBSYNC_OIDC_ALLOWED_SUBS: "user-1" };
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
      if (buf.includes("listening")) resolve(m?.[1] ?? "");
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

/** Pairs a new device key the way the settings tab does. */
export async function pair(server: TestServer, name: string): Promise<Auth> {
  const code = execFileSync(bin, ["pairing-code"], { env: { ...process.env, OBSYNC_DATA: server.dir } }).toString().trim();
  const { deviceId, key } = await pairDevice(fetchHttp, server.url, code, name);
  return new DeviceKeyAuth(fetchHttp, server.url, deviceId, key);
}

/** Runs the plugin's OIDC code flow. The mock issuer approves at once, so a fetch plays the browser. */
export async function oidcLogin(server: TestServer, name: string, tokens = new Map<string, string>()): Promise<OidcAuth> {
  const cfg = (await getAuthConfig(fetchHttp, server.url)).oidc!;
  const req = await startCodeLogin(fetchHttp, cfg, "obsidian://live-vault-sync/oauth");
  const r = await fetch(req.url, { redirect: "manual" });
  const back = new URL(r.headers.get("location")!);
  const refresh = await finishCodeLogin(fetchHttp, req, Object.fromEntries(back.searchParams));
  tokens.set("rt", refresh);
  const deviceId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  return new OidcAuth(fetchHttp, server.url, req.client, deviceId, name, { get: () => tokens.get("rt") ?? null, set: (v) => void tokens.set("rt", v) });
}

export async function makeMaster(): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.randombytes_buf(32);
}

export interface ClientOptions {
  fs?: FakeFS;
  vaultId?: string;
  auth?: Auth;
  syncPluginCode?: boolean;
  pinned?: Record<string, string>;
  compactAfter?: number;
  codec?: Codec;
  start?: boolean;
}

export async function makeClient(server: TestServer, name: string, master: Uint8Array, o: ClientOptions = {}): Promise<TestClient> {
  const auth = o.auth ?? (await pair(server, name));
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
    auth,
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
