import sodium from "libsodium-wrappers-sumo";
import type { Codec, SealKind } from "./codec";
import { foldPath } from "./paths";
import { b64dec, b64enc, toHex } from "./util";

export interface KdfParams {
  opslimit: number;
  memlimit: number;
}

const CTX = "obsinkv1";
const KEY_CHECK_TEXT = "obsink-key-check";
const VERSION = 1;

export const KDF_MIN_OPS = 1;
export const KDF_MAX_OPS = 16;
export const KDF_MIN_MEM = 8 * 1024;
export const KDF_MAX_MEM = 1024 * 1024 * 1024;
export const SALT_LEN = 16;

/** Checks values that the server sent before they go to the key derivation. */
export function validateKdf(kdf: KdfParams | null, saltLen: number): void {
  if (!kdf || !Number.isInteger(kdf.opslimit) || !Number.isInteger(kdf.memlimit)) throw new Error("server sent no kdf parameters");

  if (saltLen !== SALT_LEN) throw new Error("server sent a salt of the wrong length");

  if (kdf.opslimit < KDF_MIN_OPS || kdf.opslimit > KDF_MAX_OPS) throw new Error("server sent kdf opslimit out of range");

  if (kdf.memlimit < KDF_MIN_MEM || kdf.memlimit > KDF_MAX_MEM) throw new Error("server sent kdf memlimit out of range");
}

export async function defaultKdf(): Promise<KdfParams> {
  await sodium.ready;

  return { opslimit: sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE, memlimit: sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE };
}

export async function randomSalt(): Promise<Uint8Array> {
  await sodium.ready;

  return sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
}

export async function deriveMasterKey(passphrase: string, salt: Uint8Array, kdf: KdfParams): Promise<Uint8Array> {
  await sodium.ready;

  return sodium.crypto_pwhash(32, passphrase, salt, kdf.opslimit, kdf.memlimit, sodium.crypto_pwhash_ALG_ARGON2ID13);
}

export class SodiumCodec implements Codec {
  private contentKey: Uint8Array;
  private pathKeyKey: Uint8Array;
  private fixedNonce: Uint8Array | null = null;

  constructor(master: Uint8Array) {
    this.contentKey = sodium.crypto_kdf_derive_from_key(32, 1, CTX, master);
    this.pathKeyKey = sodium.crypto_kdf_derive_from_key(32, 2, CTX, master);
  }

  static async create(master: Uint8Array): Promise<SodiumCodec> {
    await sodium.ready;

    return new SodiumCodec(master);
  }

  useFixedNonceForTests(nonceBytes: Uint8Array): void {
    this.fixedNonce = nonceBytes;
  }

  seal(sealKind: SealKind, id: string, plainBytes: Uint8Array): Uint8Array {
    const nonce = this.fixedNonce ?? sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
    const content = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plainBytes, `${sealKind}:${id}`, null, nonce, this.contentKey);
    const out = new Uint8Array(1 + nonce.length + content.length);

    out[0] = VERSION;
    out.set(nonce, 1);
    out.set(content, 1 + nonce.length);

    return out;
  }

  open(sealKind: SealKind, id: string, sealedBytes: Uint8Array): Uint8Array {
    if (sealedBytes.length < 1 + 24 + 16 || sealedBytes[0] !== VERSION) throw new Error("bad envelope");

    const nonce = sealedBytes.subarray(1, 25);

    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sealedBytes.subarray(25), `${sealKind}:${id}`, nonce, this.contentKey);
  }

  pathKey(path: string): string {
    return toHex(sodium.crypto_generichash(32, foldPath(path), this.pathKeyKey));
  }

  makeKeyCheck(): string {
    return b64enc(this.seal("meta", "key_check", new TextEncoder().encode(KEY_CHECK_TEXT)));
  }

  verifyKeyCheck(check: string): boolean {
    try {
      return new TextDecoder().decode(this.open("meta", "key_check", b64dec(check))) === KEY_CHECK_TEXT;
    } catch {
      return false;
    }
  }
}
