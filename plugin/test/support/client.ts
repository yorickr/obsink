import { execFileSync } from "node:child_process";
import sodium from "libsodium-wrappers-sumo";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import { SyncEngine, type EngineOptions, type PluginHooks, type Status } from "../../src/engine";
import { SodiumCodec } from "../../src/crypto";
import { fetchHttp, type Http } from "../../src/http";
import { DeviceKeyAuth, OidcAuth, finishCodeLogin, getAuthConfig, pairDevice, startCodeLogin, type Auth } from "../../src/auth";
import { KV } from "../../src/store";
import type { Codec } from "../../src/codec";
import { runsHere, type PluginOverride } from "../../src/classify";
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
  vaultId: string;
  stop(): Promise<void>;
}

let counter = 0;

/** Pairs a new device key the way the settings tab does. */
export async function pair(server: TestServer, name: string): Promise<Auth> {
  const code = execFileSync(serverBin, ["pairing-code"], { env: { ...process.env, OBSINK_DATA: server.dir } }).toString().trim();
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
  collisionWaitMs?: number;
  codec?: Codec;
  start?: boolean;
  http?: Http;
  WebSocketCtor?: typeof WebSocket;
  confirmMassDelete?: EngineOptions["confirmMassDelete"];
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
    confirmMassDelete: o.confirmMassDelete,
    pluginQuietMs: 100,
    onStatus: (s, d) => {
      statuses.push(s);
      details.push(`${s}:${d ?? ""}`);
    },
    quietMs: 20,
    evictMs: 60000,
    compactAfter: o.compactAfter,
    collisionWaitMs: o.collisionWaitMs,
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
