import { PREFIX } from "../src/keys";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { Api, fetchHttp } from "../src/http";
import { unlockVault } from "../src/vault";
import { SodiumCodec, defaultKdf, deriveMasterKey, randomSalt } from "../src/crypto";
import { b64enc } from "../src/util";
import { useCluster } from "./support/cluster";
import { countingSocket, fileId, indexed, settle, waitFor } from "./support/client";

let srv: Server | null = null;

afterEach(() => {
  srv?.close();
  srv = null;
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  srv = createServer(handler);
  await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(srv!.address() as any).port}`;
}

async function makeVault(pass: string) {
  const salt = await randomSalt();
  const kdf = await defaultKdf();
  const master = await deriveMasterKey(pass, salt, kdf);
  const key_check = (await SodiumCodec.create(master)).makeKeyCheck();
  return { initialized: true, salt: b64enc(salt), kdf, key_check };
}

function fakeApi(vault: () => any, put = async () => true): Api {
  return { getVault: async () => vault(), putVault: put } as unknown as Api;
}

describe("vault identity pin", () => {
  it("pins at first unlock and accepts the same vault again", async () => {
    const v = await makeVault("pw");
    const first = await unlockVault(
      fakeApi(() => v),
      "pw",
      null,
    );
    const again = await unlockVault(
      fakeApi(() => v),
      "pw",
      first.pin,
    );
    expect(again.pin).toBe(first.pin);
  });

  it("refuses a swapped vault", async () => {
    const v = await makeVault("pw");
    const { pin } = await unlockVault(
      fakeApi(() => v),
      "pw",
      null,
    );
    const other = await makeVault("pw");
    await expect(
      unlockVault(
        fakeApi(() => other),
        "pw",
        pin,
      ),
    ).rejects.toThrow(/changed/);
  });

  it("refuses initialized:false after a pin and creates nothing", async () => {
    const v = await makeVault("pw");
    const { pin } = await unlockVault(
      fakeApi(() => v),
      "pw",
      null,
    );
    let puts = 0;
    const empty = { initialized: false, salt: null, kdf: null, key_check: null };
    await expect(
      unlockVault(
        fakeApi(
          () => empty,
          async () => (puts++, true),
        ),
        "pw",
        pin,
      ),
    ).rejects.toThrow(/no vault/);
    expect(puts).toBe(0);
  });

  it("creates a vault without a pin", async () => {
    const empty = { initialized: false, salt: null, kdf: null, key_check: null };
    let put: any;
    const r = await unlockVault(
      fakeApi(
        () => empty,
        async (...a: any[]) => ((put = a[0]), true),
      ),
      "pw",
      null,
    );
    expect(r.master.length).toBe(32);
    expect(put.salt).toBeTruthy();
  });
});

describe("server-chosen sizes", () => {
  it("rejects huge kdf values before deriving", async () => {
    const v = await makeVault("pw");
    for (const kdf of [
      { opslimit: 2, memlimit: 2 ** 40 },
      { opslimit: 1000, memlimit: 64 * 2 ** 20 },
      { opslimit: 0, memlimit: 64 * 2 ** 20 },
    ]) {
      await expect(
        unlockVault(
          fakeApi(() => ({ ...v, kdf })),
          "pw",
          null,
        ),
      ).rejects.toThrow(/out of range/);
    }
  });

  it("rejects a wrong salt length", async () => {
    const v = await makeVault("pw");
    await expect(
      unlockVault(
        fakeApi(() => ({ ...v, salt: b64enc(new Uint8Array(4)) })),
        "pw",
        null,
      ),
    ).rejects.toThrow(/salt/);
  });

  it("stops a blob download above the limit", async () => {
    let sent = 0;
    const base = await listen((_req, res) => {
      res.writeHead(200);
      const chunk = Buffer.alloc(64 * 1024);
      const tick = () => {
        if (res.destroyed) return;
        sent += chunk.length;
        if (res.write(chunk)) setImmediate(tick);
        else res.once("drain", tick);
      };
      tick();
    });
    const api = new Api(fetchHttp, base, null);
    await expect(api.getBlob("a".repeat(64), 1024 * 1024)).rejects.toThrow(/larger/);
    expect(sent).toBeLessThan(64 * 1024 * 1024);
  });

  it("stops a blob download by content-length", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { "content-length": String(10 * 1024 * 1024) });
      res.write(Buffer.alloc(1024));
    });
    const api = new Api(fetchHttp, base, null);
    await expect(api.getBlob("a".repeat(64), 1024 * 1024)).rejects.toThrow(/larger/);
  });

  it("accepts a blob within the limit", async () => {
    const base = await listen((_req, res) => res.end(Buffer.alloc(2048)));
    const api = new Api(fetchHttp, base, null);
    expect((await api.getBlob("a".repeat(64), 4096)).length).toBe(2048);
  });
});

describe("bad update from the server", () => {
  const cl = useCluster();

  it("bad_update_keeps_cursor_and_blocks_snapshot", async () => {
    const frames = countingSocket();
    const a = await cl.client("A", { WebSocketCtor: frames.Ctor, compactAfter: 1 });
    a.fs.userWrite("bad.md", "text");
    await waitFor(() => indexed(a, "bad.md"), "indexed");
    await settle(300);
    const doc = fileId(a, "bad.md");
    const eng = a.engine as any;
    eng.state.doc(doc).cursor = 0;
    await a.kv.set(PREFIX.CURSOR + doc, 0);
    frames.reset();
    eng.enqueue({ t: "update", doc, seq: 1, data: b64enc(crypto.getRandomValues(new Uint8Array(64))) });
    eng.enqueue({ t: "synced", doc, seq: 1 });
    await settle(500);
    expect(await a.kv.get(PREFIX.CURSOR + doc)).not.toBe(1);
    expect(eng.state.doc(doc).cursor).not.toBe(1);
    expect(frames.sent["snapshot"] ?? 0).toBe(0);
  });
});
