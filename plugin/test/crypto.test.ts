import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import sodium from "libsodium-wrappers-sumo";
import { SodiumCodec, defaultKdf, deriveMasterKey, validateKdf } from "../src/crypto";
import {
  ENVELOPE_OVERHEAD,
  ENVELOPE_VERSION,
  KDF_MAX_MEMLIMIT,
  KDF_MAX_OPSLIMIT,
  KDF_MIN_MEMLIMIT,
  KDF_MIN_OPSLIMIT,
  SALT_LEN,
} from "../src/protocol-constants";
import { b64enc, fromHex, toHex } from "../src/util";

const v = JSON.parse(readFileSync(new URL("../../protocol/vectors/crypto.json", import.meta.url), "utf8"));

beforeAll(async () => {
  await sodium.ready;
});

describe("crypto", () => {
  it("derives the vector master key with argon2id", async () => {
    const key = await deriveMasterKey(v.passphrase, fromHex(v.salt_hex), v.kdf);
    expect(toHex(key)).toBe(v.master_key_hex);
  });

  it("opens vector envelopes", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    for (const s of v.seals) {
      const pt = codec.open(s.kind, s.id, fromHex(s.envelope_hex));
      expect(toHex(pt)).toBe(s.plaintext_hex);
    }
  });

  it("produces the vector envelopes with a fixed nonce", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    codec.useFixedNonceForTests(fromHex(v.nonce_hex));
    for (const s of v.seals) {
      expect(toHex(codec.seal(s.kind, s.id, fromHex(s.plaintext_hex)))).toBe(s.envelope_hex);
    }
  });

  it("computes the vector path keys", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    for (const p of v.path_keys) expect(codec.pathKey(p.path)).toBe(p.key_hex);
  });

  it("uses a fresh nonce per seal", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    const a = codec.seal("update", "x", new Uint8Array([1]));
    const b = codec.seal("update", "x", new Uint8Array([1]));
    expect(toHex(a)).not.toBe(toHex(b));
    expect(a[0]).toBe(1);
  });

  it("rejects wrong aad, tampering and wrong key", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    const env = codec.seal("update", "doc1", new TextEncoder().encode("secret"));
    expect(() => codec.open("update", "doc2", env)).toThrow();
    expect(() => codec.open("snapshot", "doc1", env)).toThrow();
    const bad = env.slice();
    bad[bad.length - 1] ^= 1;
    expect(() => codec.open("update", "doc1", bad)).toThrow();
    const other = await SodiumCodec.create(sodium.randombytes_buf(32));
    expect(() => other.open("update", "doc1", env)).toThrow();
  });

  it("treats path keys as case-insensitive and normalised", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    expect(codec.pathKey("Notes/A.md")).toBe(codec.pathKey("notes\\a.MD"));
    expect(codec.pathKey("a.md")).not.toBe(codec.pathKey("b.md"));
    expect(codec.pathKey("a.md")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verifies the key check", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    const check = codec.makeKeyCheck();
    expect(codec.verifyKeyCheck(check)).toBe(true);
    const other = await SodiumCodec.create(sodium.randombytes_buf(32));
    expect(other.verifyKeyCheck(check)).toBe(false);
    expect(b64enc(new Uint8Array([1]))).toBe("AQ==");
  });

  it("keeps plaintext out of the envelope", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    const env = codec.seal("blob", "f", new TextEncoder().encode("needle-needle-needle"));
    expect(Buffer.from(env).toString("latin1")).not.toContain("needle");
  });
});

describe("protocol limits", () => {
  const withKdf = (change: object) => async () => validateKdf({ ...(await defaultKdf()), ...change }, SALT_LEN);

  it("accepts the default kdf", async () => {
    await expect(withKdf({})()).resolves.toBeUndefined();
  });

  it("rejects kdf values and salts out of range", async () => {
    for (const change of [{ opslimit: KDF_MAX_OPSLIMIT + 1 }, { opslimit: KDF_MIN_OPSLIMIT - 1 }])
      await expect(withKdf(change)()).rejects.toThrow("opslimit");
    for (const change of [{ memlimit: KDF_MAX_MEMLIMIT + 1 }, { memlimit: KDF_MIN_MEMLIMIT - 1 }])
      await expect(withKdf(change)()).rejects.toThrow("memlimit");

    const kdf = await defaultKdf();

    expect(() => validateKdf(kdf, SALT_LEN - 1)).toThrow("salt");
  });

  it("builds envelopes of the protocol layout", async () => {
    const codec = await SodiumCodec.create(fromHex(v.master_key_hex));
    const plain = new Uint8Array([1, 2, 3]);
    const env = codec.seal("update", "x", plain);

    expect(env.length).toBe(plain.length + ENVELOPE_OVERHEAD);
    expect(env[0]).toBe(ENVELOPE_VERSION);
    expect(() => codec.open("update", "x", env.subarray(0, ENVELOPE_OVERHEAD - 1))).toThrow("bad envelope");
  });
});
