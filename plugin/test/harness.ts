import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { Transport } from "../src/transport";
import { b64enc } from "../src/util";
import { dirOf } from "../src/paths";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import sodium from "libsodium-wrappers-sumo";
import { SyncEngine, type PluginHooks, type Status } from "../src/engine";
import { SodiumCodec } from "../src/crypto";
import { fetchHttp, type Http } from "../src/http";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { DeviceKeyAuth, OidcAuth, finishCodeLogin, getAuthConfig, pairDevice, startCodeLogin, type Auth } from "../src/auth";
import { KV } from "../src/store";
import type { VaultFS } from "../src/fs";
import type { Codec } from "../src/codec";
import { runsHere, type PluginOverride } from "../src/classify";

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

export const rootDir = new URL("../../", import.meta.url).pathname;
const targetDir = process.env.CARGO_TARGET_DIR ?? join(rootDir, "target");
const bin = process.env.OBSINK_SERVER_BIN ?? join(targetDir, "debug/obsink-server");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
  });
}

const issuerBin = join(targetDir, "debug/examples/mock_issuer");

export function ensureServerBinary(): void {
  if (existsSync(bin) && existsSync(issuerBin)) return;
  try {
    execFileSync("cargo", ["build", "-p", "obsink-server", "-p", "obsink", "--bins", "--examples"], { cwd: rootDir, stdio: "inherit" });
  } catch {
    execFileSync("mise", ["exec", "--", "cargo", "build", "-p", "obsink-server", "-p", "obsink", "--bins", "--examples"], { cwd: rootDir, stdio: "inherit" });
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
  return { OBSINK_OIDC_ISSUER: issuer.url, OBSINK_OIDC_CLIENT_ID: "obsink", OBSINK_OIDC_ALLOWED_SUBS: "user-1" };
}

export async function startServer(env: Record<string, string> = {}, at: { dir?: string; port?: number } = {}): Promise<TestServer> {
  ensureServerBinary();
  const dir = at.dir ?? mkdtempSync(join(tmpdir(), "obsink-test-"));
  const port = at.port ?? (await freePort());
  const proc = spawn(bin, [], { env: { ...process.env, OBSINK_DATA: dir, OBSINK_BIND: `127.0.0.1:${port}`, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  const code = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d.toString();
      const m = /pairing code[^:]*: ([A-Z0-9-]+)/.exec(buf);
      if (buf.includes("listening")) resolve(m?.[1] ?? "");
    });
    proc.on("exit", () => reject(new Error("server exited")));
  });
  const exited = new Promise<void>((resolve) => (proc.exitCode !== null ? resolve() : proc.once("exit", () => resolve())));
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

export class FakeFS implements VaultFS {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private clock = 1;
  private listener: { modified(p: string): void; deleted(p: string): void; renamed(a: string, b: string): void } | null = null;
  writes: string[] = [];
  dirs = new Set<string>();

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

  private addDirs(p: string): void {
    for (let d = dirOf(p); d; d = dirOf(d)) this.dirs.add(d);
  }

  async pruneEmptyDirs(p: string): Promise<void> {
    for (let d = dirOf(p); d; d = dirOf(d)) {
      const pre = d + "/";
      if ([...this.files.keys()].some((k) => k.startsWith(pre)) || [...this.dirs].some((k) => k.startsWith(pre))) return;
      this.dirs.delete(d);
    }
  }

  private put(p: string, data: Uint8Array): void {
    this.addDirs(p);
    this.files.set(p, { data, mtime: this.clock++ });
    this.emit(() => this.listener?.modified(p));
  }

  async rename(a: string, b: string): Promise<void> {
    const f = this.files.get(a);
    if (!f) throw new Error("ENOENT " + a);
    this.files.delete(a);
    this.files.set(b, f);
    this.addDirs(b);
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

  clone(): FakeFS {
    const c = new FakeFS();
    for (const [p, f] of this.files) c.files.set(p, { data: f.data.slice(), mtime: f.mtime });
    c.clock = this.clock;
    return c;
  }

  paths(): string[] {
    return [...this.files.keys()].sort();
  }
}

export class FoldingFS extends FakeFS {
  private fold = new Map<string, string>();

  private key(p: string): string {
    return p.toLowerCase();
  }

  async stat(p: string) {
    const real = this.fold.get(this.key(p));
    return real === undefined ? null : super.stat(real);
  }

  async read(p: string): Promise<string> {
    return super.read(this.fold.get(this.key(p)) ?? p);
  }

  async readBinary(p: string): Promise<Uint8Array> {
    return super.readBinary(this.fold.get(this.key(p)) ?? p);
  }

  async write(p: string, c: string): Promise<void> {
    return super.write(this.fold.get(this.key(p)) ?? this.track(p), c);
  }

  async writeBinary(p: string, d: Uint8Array): Promise<void> {
    return super.writeBinary(this.fold.get(this.key(p)) ?? this.track(p), d);
  }

  userWrite(p: string, c: string | Uint8Array): void {
    super.userWrite(this.fold.get(this.key(p)) ?? this.track(p), c);
  }

  private track(p: string): string {
    this.fold.set(this.key(p), p);
    return p;
  }

  async rename(a: string, b: string): Promise<void> {
    const from = this.fold.get(this.key(a));
    if (from === undefined) throw new Error("ENOENT " + a);
    const other = this.fold.get(this.key(b));
    if (other !== undefined && other !== from) throw new Error("EEXIST " + b);
    this.fold.delete(this.key(a));
    this.fold.set(this.key(b), b);
    await super.rename(from, b);
  }

  async remove(p: string): Promise<void> {
    const real = this.fold.get(this.key(p));
    if (real === undefined) return;
    this.fold.delete(this.key(p));
    await super.remove(real);
  }
}

export interface TestClient {
  name: string;
  engine: SyncEngine;
  fs: FakeFS;
  kv: KV;
  statuses: Status[];
  details: string[];
  vaultId: string;
  stop(): Promise<void>;
}

let counter = 0;

/** Pairs a new device key the way the settings tab does. */
export async function pair(server: TestServer, name: string): Promise<Auth> {
  const code = execFileSync(bin, ["pairing-code"], { env: { ...process.env, OBSINK_DATA: server.dir } }).toString().trim();
  const { deviceId, key } = await pairDevice(fetchHttp, server.url, code, name);
  return new DeviceKeyAuth(fetchHttp, server.url, deviceId, key);
}

/** Runs the plugin's OIDC code flow. The mock issuer approves at once, so a fetch plays the browser. */
export async function oidcLogin(server: TestServer, name: string, tokens = new Map<string, string>()): Promise<OidcAuth> {
  const cfg = (await getAuthConfig(fetchHttp, server.url)).oidc!;
  const req = await startCodeLogin(fetchHttp, cfg, "obsidian://obsink/oauth");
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
  pluginOverrides?: Record<string, PluginOverride>;
  plugins?: PluginHooks;
  compactAfter?: number;
  codec?: Codec;
  start?: boolean;
  http?: Http;
  WebSocketCtor?: typeof WebSocket;
}

export interface Gate {
  http: Http;
  down: boolean;
}

/** An HTTP client that fails every blob request while `down` is true. */
export function gatedHttp(): Gate {
  const gate: Gate = {
    down: false,
    http: {
      request(method, url, opts) {
        if (gate.down && url.includes("/blob/")) return Promise.reject(new Error("network down"));
        return fetchHttp.request(method, url, opts);
      },
    },
  };
  return gate;
}

export interface FrameCount {
  Ctor: typeof WebSocket;
  received: Record<string, number>;
  sent: Record<string, number>;
  reset(): void;
}

/** A WebSocket class that counts the frames by their `t` field. */
export function countingSocket(): FrameCount {
  const c: FrameCount = {
    received: {},
    sent: {},
    reset() {
      c.received = {};
      c.sent = {};
    },
    Ctor: class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", (ev) => {
          try {
            const t = JSON.parse(String(ev.data)).t;
            c.received[t] = (c.received[t] ?? 0) + 1;
          } catch {}
        });
      }

      send(data: any) {
        try {
          const t = JSON.parse(String(data)).t;
          c.sent[t] = (c.sent[t] ?? 0) + 1;
        } catch {}
        super.send(data);
      }
    },
  };
  return c;
}

/** Reads the text of a doc from its y-indexeddb database, as a restart would. */
export async function idbDoc(vaultId: string, file: string): Promise<Y.Doc> {
  const doc = new Y.Doc();
  const p = new IndexeddbPersistence(`${vaultId}:doc:${file}`, doc);
  await p.whenSynced;
  await p.destroy();
  return doc;
}

export async function idbBody(vaultId: string, file: string): Promise<string> {
  return (await idbDoc(vaultId, file)).getText("body").toString();
}

export function fileId(c: TestClient, path: string): string {
  const r = [...c.engine.files.values()].find((x) => x.path === path && !x.deleted) ?? [...c.engine.files.values()].find((x) => x.path === path);
  if (!r) throw new Error("no file " + path);
  return r.file;
}

export async function makeClient(server: TestServer, name: string, master: Uint8Array, o: ClientOptions = {}): Promise<TestClient> {
  const auth = o.auth ?? (await pair(server, name));
  const vaultId = o.vaultId ?? `t${Date.now()}-${++counter}-${name}`;
  const fs = o.fs ?? new FakeFS();
  const kv = await KV.open(`kv-${vaultId}`);
  const codec = o.codec ?? (await SodiumCodec.create(master));
  const statuses: Status[] = [];
  const details: string[] = [];
  const engine = new SyncEngine({
    fs,
    kv,
    codec,
    http: o.http ?? fetchHttp,
    WebSocketCtor: o.WebSocketCtor,
    baseUrl: server.url,
    auth,
    deviceName: name,
    vaultId,
    settings: () => ({ pluginSync: () => !!o.syncPluginCode, pluginRuns: (id) => !!o.syncPluginCode && runsHere(id, engine.sharedPlugins(), o.pluginOverrides ?? {}) }),
    pluginOverrides: () => (o.syncPluginCode ? (o.pluginOverrides ?? {}) : null),
    plugins: o.plugins,
    pluginQuietMs: 100,
    onStatus: (s, d) => {
      statuses.push(s);
      details.push(`${s}:${d ?? ""}`);
    },
    quietMs: 20,
    evictMs: 60000,
    compactAfter: o.compactAfter,
    log: process.env.OBSINK_DEBUG ? (...a) => console.log(`[${name}]`, ...a) : undefined,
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
    details,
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

export function indexed(c: TestClient, path: string): boolean {
  return [...c.engine.files.values()].some((r) => r.path === path && r.rev > 0 && !r.deleted);
}

export function livePaths(c: TestClient): string[] {
  return [...c.engine.files.values()].filter((r) => !r.deleted).map((r) => r.path).sort();
}

export async function settle(ms = 300): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export function sql(server: TestServer, query: string): string {
  return execFileSync("sqlite3", [join(server.dir, "sync.db"), query]).toString().trim();
}

export interface RawClient {
  tr: Transport;
  messages: any[];
  push(doc: string, data: Uint8Array): Promise<any>;
  close(): void;
}

/** Opens a bare transport on the server with the session of a device. It never seals or opens anything. */
export async function rawClient(server: TestServer, auth: Auth): Promise<RawClient> {
  const messages: any[] = [];
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const tr = new Transport({
    url: server.url.replace(/^http/, "ws") + "/ws",
    auth,
    onMessage: (m) => messages.push(m),
    onOpen: open,
    onClose: () => {},
  });
  tr.start();
  await opened;
  return {
    tr,
    messages,
    push: (doc, data) => tr.request({ t: "push", doc, data: b64enc(data) }),
    close: () => tr.stop(),
  };
}
