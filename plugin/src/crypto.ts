import sodium from "libsodium-wrappers-sumo";
import type { Codec, SealKind } from "./codec";
import { foldPath } from "./paths";
import {
  ENVELOPE_OVERHEAD,
  ENVELOPE_VERSION,
  KDF_INTERACTIVE,
  KDF_MAX_MEMLIMIT,
  KDF_MAX_OPSLIMIT,
  KDF_MIN_MEMLIMIT,
  KDF_MIN_OPSLIMIT,
  NONCE_LEN,
  SALT_LEN,
} from "./protocol-constants";
import { b64dec, b64enc, toHex } from "./util";

export interface KdfParams {
  opslimit: number;
  memlimit: number;
}

const CTX = "obsinkv1";
const KEY_CHECK_TEXT = "obsink-key-check";

/** Checks values that the server sent before they go to the key derivation. */
export function validateKdf(kdf: KdfParams | null, saltLen: number): void {
  if (!kdf || !Number.isInteger(kdf.opslimit) || !Number.isInteger(kdf.memlimit))
    throw new Error("server sent no kdf parameters");

  if (saltLen !== SALT_LEN) throw new Error("server sent a salt of the wrong length");

  if (kdf.opslimit < KDF_MIN_OPSLIMIT || kdf.opslimit > KDF_MAX_OPSLIMIT)
    throw new Error("server sent kdf opslimit out of range");

  if (kdf.memlimit < KDF_MIN_MEMLIMIT || kdf.memlimit > KDF_MAX_MEMLIMIT)
    throw new Error("server sent kdf memlimit out of range");
}

export async function defaultKdf(): Promise<KdfParams> {
  return { ...KDF_INTERACTIVE };
}

export async function randomSalt(): Promise<Uint8Array> {
  await sodium.ready;

  return sodium.randombytes_buf(SALT_LEN);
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
    const nonce = this.fixedNonce ?? sodium.randombytes_buf(NONCE_LEN);
    const content = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plainBytes,
      `${sealKind}:${id}`,
      null,
      nonce,
      this.contentKey,
    );
    const out = new Uint8Array(1 + nonce.length + content.length);

    out[0] = ENVELOPE_VERSION;
    out.set(nonce, 1);
    out.set(content, 1 + nonce.length);

    return out;
  }

  open(sealKind: SealKind, id: string, sealedBytes: Uint8Array): Uint8Array {
    if (sealedBytes.length < ENVELOPE_OVERHEAD || sealedBytes[0] !== ENVELOPE_VERSION) throw new Error("bad envelope");

    const nonce = sealedBytes.subarray(1, 1 + NONCE_LEN);

    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      sealedBytes.subarray(1 + NONCE_LEN),
      `${sealKind}:${id}`,
      nonce,
      this.contentKey,
    );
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
