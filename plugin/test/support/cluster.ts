import { afterEach, beforeEach } from "vitest";
import { startServer, restartServer, type TestServer } from "./server";
import {
  makeClient,
  makeMaster,
  waitFor,
  settle,
  indexed,
  deviceReport,
  forgetDevices,
  type ClientOptions,
  type TestClient,
} from "./client";
import type { FakeFS } from "./fs";

export interface Cluster {
  server: TestServer;
  readonly master: Uint8Array;
  client(name: string, o?: ClientOptions): Promise<TestClient>;
  track(...cs: TestClient[]): void;
  pairOf(): Promise<[TestClient, TestClient]>;
  group(names: string[], fss?: FakeFS[]): Promise<TestClient[]>;
  offline(...cs: TestClient[]): Promise<void>;
  resumeAll(...cs: TestClient[]): void;
  restartAs(c: TestClient, fs: FakeFS): Promise<TestClient>;
  onCleanup(fn: () => Promise<void> | void): void;
  replaceServer(env?: Record<string, string>): Promise<void>;
  restart(env?: Record<string, string>): Promise<void>;
  reset(): Promise<void>;
}

const STUCK_MS = 60_000;

/** Connected, and the first index pull is done, so the engine takes local writes. */
const synced = (c: TestClient): boolean => c.engine.connected && (c.engine as any).ready;

/** Starts a server and a master key before each test. Stops the clients, then the server, after each test. */
export function useCluster(opts: { serverEnv?: Record<string, string> } = {}): Cluster {
  let server: TestServer | undefined;
  let master: Uint8Array | undefined;
  const clients: TestClient[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];

  async function stopAll(): Promise<void> {
    for (const c of clients.splice(0)) await c.stop().catch(() => {});
    for (const f of cleanups.splice(0)) await Promise.resolve(f()).catch(() => {});
  }

  beforeEach(async () => {
    server = await startServer(opts.serverEnv);
    master = await makeMaster();
  });

  afterEach(async ({ task }) => {
    const failed = task.result?.state === "fail";
    if (failed) console.log(`\n=== ${task.name} failed\n${deviceReport()}`);
    const stuck = setTimeout(() => console.log(`\n=== ${task.name}: cleanup hangs\n${deviceReport()}`), STUCK_MS);
    try {
      await stopAll();
    } finally {
      clearTimeout(stuck);
      forgetDevices();
      server?.stop();
    }
  });

  const cl: Cluster = {
    get server() {
      return server!;
    },
    set server(s: TestServer) {
      server = s;
    },
    get master() {
      return master!;
    },
    async client(name, o = {}) {
      const c = await makeClient(server!, name, master!, o);
      clients.push(c);
      await waitFor(() => synced(c), name + " connected");
      return c;
    },
    track(...cs) {
      clients.push(...cs);
    },
    async pairOf() {
      const a = await makeClient(server!, "A", master!);
      const b = await makeClient(server!, "B", master!);
      clients.push(a, b);
      await waitFor(() => synced(a) && synced(b), "both connected");
      return [a, b];
    },
    async group(names, fss = []) {
      const out: TestClient[] = [];
      for (const [i, n] of names.entries()) out.push(await makeClient(server!, n, master!, { fs: fss[i] }));
      clients.push(...out);
      await waitFor(() => out.every((c) => c.engine.connected), "all connected");
      return out;
    },
    async offline(...cs) {
      for (const c of cs) c.engine.pause();
      await waitFor(() => cs.every((c) => !c.engine.connected), cs.length === 1 ? cs[0].name + " offline" : "offline");
    },
    resumeAll(...cs) {
      for (const c of cs) c.engine.resume();
    },
    async restartAs(a, fs) {
      await a.stop();
      const auth = (a.engine as any).o.auth;
      const next = await makeClient(server!, a.name, master!, { fs, vaultId: a.vaultId, auth });
      clients.push(next);
      return next;
    },
    onCleanup(fn) {
      cleanups.push(fn);
    },
    async replaceServer(env = {}) {
      server!.stop();
      server = await startServer(env);
    },
    async restart(env) {
      server = await restartServer(server!, env);
    },
    async reset() {
      server!.stop();
      await stopAll();
      server = await startServer();
    },
  };
  return cl;
}

/** Two devices write the same path while both are offline. A syncs first, then B. */
export async function clashBetween(
  a: TestClient,
  b: TestClient,
  path: string,
  textA = "from A",
  textB = "from B",
): Promise<void> {
  a.engine.pause();
  b.engine.pause();
  await settle(200);
  a.fs.userWrite(path, textA);
  b.fs.userWrite(path, textB);
  await waitFor(() => !!a.engine.recByPath(path) && !!b.engine.recByPath(path), "both files registered");
  await settle(300);
  a.engine.resume();
  await waitFor(() => indexed(a, path), "A indexed");
  b.engine.resume();
}

/** Two devices write the same path with different content. B keeps both versions. */
export async function conflictBetween(a: TestClient, b: TestClient, path: string): Promise<void> {
  const stem = path.replace(/\.[^.]*$/, "");
  await clashBetween(a, b, path);
  await waitFor(() => [...b.fs.files.keys()].filter((p) => p.startsWith(stem)).length === 2, "both versions kept");
}
