import type { Api } from "./http";
import { SodiumCodec, defaultKdf, deriveMasterKey, randomSalt, validateKdf } from "./crypto";
import { b64dec, b64enc, toHex } from "./util";

export async function vaultPin(salt: string, keyCheck: string): Promise<string> {
  const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${keyCheck}`));

  return toHex(new Uint8Array(buffer));
}

/** Derives the master key. With a stored `pin`, the server must still hold the same vault. Returns the key and the pin to store. */
export async function unlockVault(
  api: Api,
  passphrase: string,
  pin: string | null,
): Promise<{ master: Uint8Array; pin: string }> {
  for (;;) {
    const vault = await api.getVault();

    if (!vault.initialized) {
      if (pin)
        throw new Error("the server has no vault, but this device used one before. Refusing to create a new vault");

      const salt = await randomSalt();
      const kdf = await defaultKdf();
      const master = await deriveMasterKey(passphrase, salt, kdf);
      const codec = await SodiumCodec.create(master);
      const keyCheck = codec.makeKeyCheck();

      if (!(await api.putVault({ salt: b64enc(salt), kdf, key_check: keyCheck }))) continue;

      return { master, pin: await vaultPin(b64enc(salt), keyCheck) };
    }

    const salt = b64dec(vault.salt!);
    const now = await vaultPin(vault.salt!, vault.key_check!);

    if (pin && pin !== now) throw new Error("the vault on the server changed since this device first unlocked");

    validateKdf(vault.kdf!, salt.length);
    const master = await deriveMasterKey(passphrase, salt, vault.kdf!);
    const codec = await SodiumCodec.create(master);

    if (!codec.verifyKeyCheck(vault.key_check!)) throw new Error("wrong passphrase");

    return { master, pin: now };
  }
}
