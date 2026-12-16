import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { signedMessage } from "../src/auth";
import { b64dec, toHex } from "../src/util";

const v = JSON.parse(readFileSync(new URL("../../protocol/vectors/auth.json", import.meta.url), "utf8"));
const ALG = { name: "ECDSA", hash: "SHA-256" };

async function publicKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    b64dec(v.pubkey) as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

describe("auth vectors with WebCrypto", () => {
  it("builds the exact signed message", () => {
    expect(toHex(signedMessage(v.device_id, b64dec(v.nonce)))).toBe(v.message_hex);
  });

  it("verifies the valid signature and rejects the tampered one", async () => {
    const key = await publicKey();
    const msg = signedMessage(v.device_id, b64dec(v.nonce)) as BufferSource;
    expect(await crypto.subtle.verify(ALG, key, b64dec(v.sig) as BufferSource, msg)).toBe(true);
    expect(await crypto.subtle.verify(ALG, key, b64dec(v.tampered_sig) as BufferSource, msg)).toBe(false);
  });

  it("makes raw 64-byte signatures and 65-byte public keys", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    expect(pair.privateKey.extractable).toBe(false);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    expect(raw.length).toBe(65);
    expect(raw[0]).toBe(4);
    const sig = await crypto.subtle.sign(ALG, pair.privateKey, signedMessage("x", new Uint8Array(32)) as BufferSource);
    expect(sig.byteLength).toBe(64);
  });
});
