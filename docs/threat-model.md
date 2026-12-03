# Threat model

Protects against:

- A server operator, a host, or a backup thief who reads the database or the blob folder. They see ciphertext, file IDs, file types, the `deleted` flag of each file, `path_key` (equal paths, and a new value after a rename), blob hashes and sizes, update sizes and times, snapshot counts, sizes and times, the number of devices, device names and login methods, and which device sent each awareness message.
- A network attacker. Use HTTPS. Content is encrypted even without it.
- A tampered update or blob. XChaCha20-Poly1305 rejects it. The AAD binds the data to its kind and ID.

Does not protect against:

- A malicious server that drops, delays, or replays old updates. Clients cannot prove that the log is complete.
- Traffic analysis. The server sees when a file changes and how large the change is.
- A stolen unlocked device. The master key is in the device's local storage.
- A weak passphrase. Argon2id (libsodium interactive limits) slows guessing, but a guessable passphrase is still guessable. The server holds the salt and a key check value, so an attacker with the database can guess offline.
- A malicious server that sends weak Argon2id parameters. The clients refuse a `salt` that is not 16 bytes, `opslimit` outside 1 to 16, and `memlimit` outside 8 KiB to 1 GiB (`KdfParams::validate`, `validateKdf`). A value inside the range can still be weaker than the default.
- A malicious server that answers `initialized: false` or a different vault. Each device stores a pin (SHA-256 of `salt` and `key_check`) at its first unlock, and refuses a changed or missing vault. The first unlock of a device trusts the server. A device that has not unlocked since the pin was added has no pin until its next unlock.
- A server restored from an old backup, when a device reconnects after the server has taken new writes. A device pulls the whole index again only when the server index revision is lower than its own. At an equal or higher revision it keeps its own state and can miss entries of the restored index. A file that is on a device but not in the restored index stays on that device and does not sync.
- A device with the passphrase, on devices where "Install and update plugins from other devices" is on, for the plugins that run on that device. Each such device uploads all its installed plugins with a newer `version` than the server copy. It can send plugin code that the other devices run. It can also add a plugin ID to the shared list `.obsidian/obsink-plugins.json`, so that the plugin runs on each device where it has no "Always off here" override. The server cannot change the code, because blobs are encrypted. Each install or update shows a notice and an activity entry with the plugin ID, the version and the sending device name. The device name comes from the sender and can be false.
- A malicious server that serves an older plugin bundle with a higher index `rev`. The rollback check refuses an older `version` only at a `rev` that is not higher than the last applied one.
- A lost passphrase. There is no recovery.
- A stolen device key or refresh token. Revoke the device (`obsink-server devices revoke <id>`), or remove the user at the IdP or from `OBSINK_OIDC_ALLOWED_SUBS`.
- A compromised IdP, when OIDC is on. The IdP decides who is a user in the allowlist.

Login:

- There is no long-lived token. A device logs in and gets a session. A session lasts `OBSINK_SESSION_TTL_SECS` (default 1 hour). The server keeps sessions in memory only.
- Device key: each device makes its own P-256 key. The plugin key is a non-extractable WebCrypto key in IndexedDB. The CLI key is in the OS keyring, or in a `0600` file. The device signs a one-time server nonce to log in. The server stores only the public key.
- OIDC: the device logs in at your identity provider. The server accepts the IdP's JWT access token with the configured issuer, audience and `sub` allowlist. The device keeps only the refresh token.
- The server database holds no secret that can log in: no token, no session, no private key.
- Pairing codes last 15 minutes, work once, and the server clears all codes after 10 wrong tries.
- A revoked device loses its sessions at its next request. An OIDC user removed at the IdP or from the allowlist loses access at the next session login, so within the session lifetime.

Crypto:

- Key: Argon2id of the passphrase with a random vault salt. The key never goes to the server.
- Subkeys from `crypto_kdf_derive_from_key`: one for content, one for path keys.
- Every update, snapshot, blob, index entry meta, and awareness message is `0x01 || nonce(24) || XChaCha20-Poly1305(...)`.
- The plugin uses `libsodium-wrappers-sumo`, because Argon2 is not in the standard build.
