import { dbName, folderNamespace } from "../../src/keys";
import { execFileSync } from "node:child_process";
import { format } from "node:util";
import sodium from "libsodium-wrappers-sumo";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { SyncEngine, type EngineOptions, type PluginHooks, type Status, STATUS_TEXT } from "../../src/engine";
import { SodiumCodec } from "../../src/crypto";
import { fetchHttp, type Http } from "../../src/http";
import {
  DeviceKeyAuth,
  OidcAuth,
  finishCodeLogin,
  getAuthConfig,
  pairDevice,
  startCodeLogin,
  type Auth,
} from "../../src/auth";
import { KV } from "../../src/store";
import type { Codec } from "../../src/codec";
import { DEFAULT_MASS_DELETE, VaultSettingsStore, type MassDeleteRule } from "../../src/settings";
import { CONFIG_DIR, runsHere, type PluginOverride } from "../../src/classify";
import { serverBin } from "./binaries";
import { FakeFS } from "./fs";
import type { TestServer } from "./server";

export interface TestClient {
  name: string;
  engine: SyncEngine;
  fs: FakeFS;
  kv: KV;
  statuses: Status[];
  details: string[];
  /** The engine log, with the time of each line. */
  log: string[];
  notices: string[];
  vaultId: string;
  vaultSettings: VaultSettingsStore;
  stop(): Promise<void>;
}

let counter = 0;

/** Pairs a new device key the way the settings tab does. */
export async function pair(server: TestServer, name: string): Promise<Auth> {
  const code = execFileSync(serverBin, ["pairing-code"], { env: { ...process.env, OBSINK_DATA: server.dir } })
    .toString()
    .trim();
  const { deviceId, key } = await pairDevice(fetchHttp, server.url, code, name);
  return new DeviceKeyAuth(fetchHttp, server.url, deviceId, key);
}

/** Runs the plugin's OIDC code flow. The mock issuer approves at once, so a fetch plays the browser. */
export async function oidcLogin(
  server: TestServer,
  name: string,
  tokens = new Map<string, string>(),
): Promise<OidcAuth> {
  const cfg = (await getAuthConfig(fetchHttp, server.url)).oidc!;
  const req = await startCodeLogin(fetchHttp, cfg, "obsidian://obsink/oauth");
  const r = await fetch(req.url, { redirect: "manual" });
  const back = new URL(r.headers.get("location")!);
  const refresh = await finishCodeLogin(fetchHttp, req, Object.fromEntries(back.searchParams));
  tokens.set("rt", refresh);
  const deviceId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  return new OidcAuth(fetchHttp, server.url, req.client, deviceId, name, {
    get: () => tokens.get("rt") ?? null,
    set: (v) => void tokens.set("rt", v),
  });
}

export async function makeMaster(): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.randombytes_buf(32);
}

export interface ClientOptions {
  fs?: FakeFS;
  vaultId?: string;
  folder?: string;
  auth?: Auth;
  syncPluginCode?: boolean;
  pluginOverrides?: Record<string, PluginOverride>;
  plugins?: PluginHooks;
  compactAfter?: number;
  pullBatch?: number;
  collisionWaitMs?: number;
  blobRetryMs?: readonly number[];
  codec?: Codec;
  start?: boolean;
  http?: Http;
  WebSocketCtor?: typeof WebSocket;
  confirmMassDelete?: EngineOptions["confirmMassDelete"];
  massDelete?: MassDeleteRule;
  configDir?: string;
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
  const r =
    c.engine.files.values().find((x) => x.path === path && !x.deleted) ??
    c.engine.files.values().find((x) => x.path === path);
  if (!r) throw new Error("no file " + path);
  return r.file;
}

/** The number of frames of all test engines, without keepalives. It stops only when no engine syncs. */
let frames = 0;

/** The highest `seq` of each document that an engine received or got acknowledged on its current socket. */
const received = new WeakMap<SyncEngine, Map<string, number>>();

/** A WebSocket class that records those `seq` values. A new socket starts empty, because a restored server counts from an older value. */
function recordingSocket(Base: typeof WebSocket, seqs: Map<string, number>): typeof WebSocket {
  return class extends Base {
    private pushed = new Map<string, string>();

    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      seqs.clear();
      this.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.t !== "pong") frames++;
        const doc: string | undefined = m.t === "ack" ? this.pushed.get(m.id) : m.doc;
        const seq: number | undefined = m.seq ?? m.upto;
        if (doc && seq !== undefined) seqs.set(doc, Math.max(seq, seqs.get(doc) ?? 0));
      });
    }

    send(data: any) {
      const m = JSON.parse(String(data));
      if (m.t !== "ping") frames++;
      if (m.t === "push") this.pushed.set(m.id, m.doc);
      super.send(data);
    }
  };
}

export async function makeClient(
  server: TestServer,
  name: string,
  master: Uint8Array,
  o: ClientOptions = {},
): Promise<TestClient> {
  const auth = o.auth ?? (await pair(server, name));
  const vaultId = o.vaultId ?? `t${Date.now()}-${++counter}-${name}`;
  const fs = o.fs ?? new FakeFS();
  const namespace = await folderNamespace(vaultId, o.folder);
  const kv = await KV.open(dbName(namespace));
  const codec = o.codec ?? (await SodiumCodec.create(master));
  const statuses: Status[] = [];
  const details: string[] = [];
  const log: string[] = [];
  const seqs = new Map<string, number>();
  const notices: string[] = [];
  const configDir = o.configDir ?? CONFIG_DIR;
  const vaultSettings = new VaultSettingsStore(configDir);
  const engine = new SyncEngine({
    fs,
    kv,
    codec,
    http: o.http ?? fetchHttp,
    WebSocketCtor: recordingSocket(o.WebSocketCtor ?? WebSocket, seqs),
    baseUrl: server.url,
    auth,
    deviceName: name,
    vaultId: namespace,
    settings: () => ({
      configDir,
      allowlist: vaultSettings.allowlist,
      largeFileBytes: () => vaultSettings.largeFileBytes,
      pluginSync: () => !!o.syncPluginCode,
      pluginRuns: (id) => !!o.syncPluginCode && runsHere(id, engine.bundles.sharedPlugins(), o.pluginOverrides ?? {}),
    }),
    vaultSettings,
    massDelete: () => o.massDelete ?? DEFAULT_MASS_DELETE,
    pluginOverrides: () => (o.syncPluginCode ? (o.pluginOverrides ?? {}) : null),
    plugins: o.plugins,
    confirmMassDelete: o.confirmMassDelete,
    pluginQuietMs: 100,
    onStatus: (s, d) => {
      statuses.push(s);
      details.push(`${s}:${d ? STATUS_TEXT[d] : ""}`);
    },
    notice: (message) => notices.push(message),
    quietMs: 20,
    evictMs: 60000,
    compactAfter: o.compactAfter,
    pullBatch: o.pullBatch,
    collisionWaitMs: o.collisionWaitMs,
    blobRetryMs: o.blobRetryMs,
    log: (...a) => {
      log.push(`${stamp(Date.now())} ${format(...a)}`);
      if (process.env.OBSINK_DEBUG) console.log(`[${name}]`, ...a);
    },
  });
  fs.attach({
    modified: (p) => engine.notifyModified(p),
    deleted: (p) => engine.notifyDeleted(p),
    renamed: (a, b) => engine.notifyRenamed(a, b),
  });
  running.add(engine);
  received.set(engine, seqs);
  const client: TestClient = {
    name,
    engine,
    fs,
    kv,
    statuses,
    details,
    log,
    notices,
    vaultId,
    vaultSettings,
    async stop() {
      running.delete(engine);
      await engine.stop();
      kv.close();
    },
  };
  made.push(client);
  if (o.start !== false) await engine.start();
  return client;
}

const made: TestClient[] = [];
const REPORT_LINES = 300;

const stamp = (time: number): string => new Date(time).toISOString().slice(11, 23);

/** The pending work, the log and the activity of each device of the current test. */
export function deviceReport(): string {
  return made
    .map((c) => {
      const activity = c.engine
        .activity()
        .map((e) => `${stamp(e.time)} * ${e.kind} ${e.path ?? ""} ${e.message ?? ""}`);
      const lines = [...c.log, ...activity].sort().slice(-REPORT_LINES);
      const state = `connected=${c.engine.connected} pending=[${c.engine.pendingWork().join(", ")}] files=[${c.fs.paths().join(", ")}]`;
      return [`--- device ${c.name} ${state}`, ...lines].join("\n");
    })
    .join("\n");
}

export function forgetDevices(): void {
  made.length = 0;
}

/** A limit that only a hang reaches, so that a busy machine does not fail a test. */
const HANG_MS = 120_000;

/** True after `HANG_MS` without a frame. A long sync that moves does not count. */
function hangCheck(): () => boolean {
  let last = frames;
  let since = Date.now();
  return () => {
    if (frames !== last) {
      last = frames;
      since = Date.now();
    }
    return Date.now() - since > HANG_MS;
  };
}

export async function waitFor(fn: () => boolean | Promise<boolean>, what = "condition"): Promise<void> {
  const hung = hangCheck();
  for (;;) {
    if (await fn()) return;
    if (hung()) throw new Error("timeout waiting for " + what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function indexed(c: TestClient, path: string): boolean {
  return c.engine.files.values().some((r) => r.path === path && r.rev > 0 && !r.deleted);
}

export function livePaths(c: TestClient): string[] {
  return c.engine.files
    .values()
    .filter((r) => !r.deleted)
    .map((r) => r.path)
    .sort();
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

const running = new Set<SyncEngine>();

/** True when the connected engines of each server have the same index revision and received the same document updates,
 *  so no change is on its way to one of them. */
function samePosition(engines: any[]): boolean {
  const servers = new Map<string, Map<string, number>>();
  return engines
    .filter((e) => e.connected)
    .every((e) => {
      const seen = servers.get(e.o.baseUrl) ?? new Map<string, number>();
      servers.set(e.o.baseUrl, seen);
      return [["index", e.indexRev] as const, ...received.get(e)!].every(([key, value]) => {
        if (!seen.has(key)) seen.set(key, value);
        return seen.get(key) === value;
      });
    });
}

/** The pending work and the position of an engine. */
function describe(engine: any): string {
  const seqs = [...received.get(engine)!]
    .slice(0, 20)
    .map(([doc, seq]) => `${engine.files.get(doc)?.path ?? doc}=${seq}`);
  return `${engine.o.deviceName} pending=[${engine.pendingWork().join(", ")}] rev=${engine.indexRev} seqs=[${seqs.join(", ")}]`;
}

/** Returns after all running engines had no work for `ms`. A busy machine makes this longer, not wrong. */
export async function settle(ms = 300): Promise<void> {
  const hung = hangCheck();
  let since = Date.now();
  let inboxes: unknown[] = [];
  while (Date.now() - since < ms) {
    await sleep(Math.min(ms, 20));
    const engines: any[] = [...running];
    const next = engines.map((e) => e.inbox);
    if (!engines.every((e) => e.idle()) || !samePosition(engines) || next.some((p, i) => p !== inboxes[i]))
      since = Date.now();
    inboxes = next;
    if (hung()) {
      throw new Error("timeout waiting for idle engines: " + engines.map(describe).join("; "));
    }
  }
}
