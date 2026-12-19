# Threat model

**Summary:** The server sees only ciphertext and some metadata. Your passphrase and your devices are the weak points.

## Protects against

- **A reader of the database or blob folder** (server operator, host, backup thief). They see only:
  - ciphertext;
  - file IDs, file types, the `deleted` flag, blob hashes and sizes;
  - `path_key`, which shows equal paths and changes on a rename;
  - update and snapshot sizes, counts and times;
  - device count, device names, login methods;
  - which device sent each awareness message;
  - the audit log: device, kind, time, doc ID and size.
- **A network attacker.** Content is encrypted even without HTTPS.
- **A tampered update or blob.** XChaCha20-Poly1305 rejects it. The AAD binds the data to its kind and ID.

## Does not protect against

- **A compromised server that changes its answers.** Content stays encrypted. The server can drop, delay or replay updates. It can send weak Argon2id parameters, a different vault or old plugin bundles.
- **A stolen unlocked device.** The master key is in the local storage of the device.
- **A weak passphrase.** The server holds the salt and the key check value. An attacker with the database can guess offline.
- **A lost passphrase.** There is no recovery.
- **A compromised client.** A device that has the passphrase can attack the other devices through plugin sync, when "Install and update plugins from other devices" is on.
  - The device uploads each installed plugin that has a newer `version` than the server copy.
  - It can send plugin code that other devices run.
  - It can add a plugin ID to `.obsidian/obsink-plugins.json`. The plugin then runs on each device that has no "Always off here" override.
  - The server cannot change the code, because blobs are encrypted.
  - Each install or update shows a notice and an activity entry with the plugin ID, the version and the sender device name. The sender sets the name, so it can be false.
- **A stolen device key or refresh token.**
- **A compromised IdP, when OIDC is on.** The IdP decides who is in the allowlist.

## Login

- No long-lived token exists. A device logs in and gets a session. The server keeps sessions in memory only.
- A session lasts `OBSINK_SESSION_TTL_SECS` (default 1 hour).
- **Device key:**
  - Each device makes its own P-256 key.
  - The plugin key is non-extractable and stays in IndexedDB.
  - The CLI key is in the OS keyring, or in a `0600` file.
  - The device signs a one-time server nonce. The nonce expires after `OBSINK_CHALLENGE_TTL_SECS` (default 30 seconds).
  - The server stores only the public key.
- **OIDC:**
  - The device logs in at the IdP and keeps only the refresh token.
  - The server accepts the JWT access token only with the configured issuer and audience, and a `sub` in the allowlist.
- The database holds no secret that can log in.
- **Pairing codes:** a code lasts `OBSINK_PAIRING_TTL_SECS` (default 900 s) and works once.
- **Revoked device:** it loses its sessions at its next request.
- **OIDC user removed at the IdP or from the allowlist:** loses access at the next session login, so within the session lifetime.

## Crypto

- The key is Argon2id of the passphrase with a random vault salt (libsodium interactive limits). The key never goes to the server.
- `crypto_kdf_derive_from_key` makes two subkeys: one for content, one for path keys.
- Every update, snapshot, blob, index entry meta and awareness message is `0x01 || nonce(24) || XChaCha20-Poly1305(...)`.
- The plugin uses `libsodium-wrappers-sumo`, because the standard build has no Argon2.
