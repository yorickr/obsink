import sodium from "libsodium-wrappers-sumo";
import { writeFileSync } from "node:fs";

await sodium.ready;
const hex = (u) => Buffer.from(u).toString("hex");
const kdf = { opslimit: 2, memlimit: 8 * 1024 * 1024 };
const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const master = sodium.crypto_pwhash(
  32,
  "correct horse battery staple",
  salt,
  kdf.opslimit,
  kdf.memlimit,
  sodium.crypto_pwhash_ALG_ARGON2ID13,
);
const contentKey = sodium.crypto_kdf_derive_from_key(32, 1, "obsinkv1", master);
const pathKeyKey = sodium.crypto_kdf_derive_from_key(32, 2, "obsinkv1", master);
const nonce = Uint8Array.from({ length: 24 }, (_, i) => 0xa0 + i);
const seal = (kind, id, text) => {
  const pt = new TextEncoder().encode(text);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, `${kind}:${id}`, null, nonce, contentKey);
  return { kind, id, plaintext_hex: hex(pt), envelope_hex: "01" + hex(nonce) + hex(ct) };
};
const pathKey = (p) => hex(sodium.crypto_generichash(32, p, pathKeyKey));
writeFileSync(
  new URL("../../protocol/vectors/crypto.json", import.meta.url),
  JSON.stringify(
    {
      passphrase: "correct horse battery staple",
      kdf,
      salt_hex: hex(salt),
      master_key_hex: hex(master),
      content_key_hex: hex(contentKey),
      path_key_key_hex: hex(pathKeyKey),
      nonce_hex: hex(nonce),
      seals: [
        seal("update", "0123456789abcdef0123456789abcdef", "hello update"),
        seal("meta", "key_check", "obsink-key-check"),
      ],
      path_keys: [
        { path: "Notes/A.md", fold: "notes/a.md", key_hex: pathKey("notes/a.md") },
        { path: "Café.md", fold: "café.md", key_hex: pathKey("café.md") },
      ],
    },
    null,
    2,
  ) + "\n",
);
