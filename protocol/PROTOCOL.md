# Protocol v1

One server hosts one vault. All payload bytes (updates, snapshots, blobs, index metadata, awareness) are opaque ciphertext to the server. Binary fields are base64 (standard alphabet, padded) inside JSON text frames.

## Identifiers

- file ID: 32 lowercase hex chars (128 random bits), assigned by the creating client.
- doc ID: equals the file ID of the file it belongs to. Docs exist for types `note`, `canvas`, `data`, `config`.
- blob hash: 64 lowercase hex chars, SHA-256 of the stored bytes (ciphertext).
- path key: 64 lowercase hex chars, keyed BLAKE2b-256 (`crypto_generichash`, key = path-key key) of `foldPath(path)`, hex encoded.

## Path normalisation (client side, vectors in `vectors/paths.json`)

`normalizePath`: convert `\` to `/`, apply Unicode NFC, drop leading `./` and `/`, collapse repeated `/`, drop a trailing `/`. Paths that are empty, or that contain a `.`, `..` or empty segment after this, are invalid.
`foldPath`: `normalizePath`, then `toLowerCase`, then NFC again.
The server never sees paths. It enforces uniqueness of the path key among non-deleted files, which gives case-insensitive uniqueness on every OS.

Allowlist patterns (vector keys `allowlist` and `invalid_allowlist`):

- `/` separates the segments. A segment `**` matches zero or more path segments. `*` matches any run of characters in one segment. `?` matches one character. All other characters are literal.
- A pattern must match the whole path. Matching ignores case, as `foldPath` does.
- A wildcard does not match a segment that starts with `.`, unless the pattern segment starts with `.`.
- A first segment `.obsidian` means the config folder of the device.
- A pattern that is empty, or that has an empty, `.` or `..` segment, is invalid.

## Login and sessions

A device logs in with one of two methods and gets a session. A server enables one method or both.

- Session: 32 random bytes, lowercase hex. The server keeps sessions in memory only: `session -> {device, method, expires}`. A restart drops all sessions. Clients then log in again.
- Lifetime: `OBSINK_SESSION_TTL_SECS` (default 3600). `expires` is a Unix time in seconds.
- A session is valid only while its device is not revoked. A revoked device loses its sessions at its next request, and cannot log in again. The body limit of every route but `PUT /blob/<hash>` is 64 KiB (`413`).
- There is no long-lived device token.

### Method `device_key`

Each device has its own P-256 key. The private key never leaves the device.

- Algorithm: ECDSA P-256 with SHA-256.
- Public key: uncompressed SEC1 point (65 bytes, first byte `0x04`), base64.
- Signature: raw `r || s` (64 bytes, IEEE P1363), base64. This is the WebCrypto format.
- Signed message: `"obsink-auth-v1" || 0x00 || device_id || 0x00 || nonce`. `device_id` is ASCII. `nonce` is the decoded 32 bytes. Vectors: `vectors/auth.json`.
- A nonce is one-time and valid for `OBSINK_CHALLENGE_TTL_SECS` (default 30 s). The server removes it before it checks it. The server keeps at most `OBSINK_MAX_CHALLENGES` (default 10 000) open nonces and drops the oldest when full.
- The server returns a nonce for an unknown `device_id` too. A caller cannot learn which device IDs exist.
- Every failed login gives `401` with the same empty body.

### Method `oidc`

The device logs in at an OpenID Connect identity provider (IdP). The server accepts the IdP's JWT access token.

- The server reads `<issuer>/.well-known/openid-configuration` and the `jwks_uri` at start. It fetches the JWKS again for an unknown `kid`, at most one time per minute.
- Checks: the signature (`RS256`, `ES256` or `EdDSA` only), `iss` equals the issuer, `aud` contains the audience, `exp` and `nbf` with 60 s skew, `sub` is in the allowlist. Any failure, or an opaque token, gives `401`.
- `device_id` is 16 random bytes, hex, made once by the client. The session device is `oidc:<device_id>`. The server stores the device row on each login.
- Plugin: authorization code with PKCE S256, redirect `obsidian://obsink/oauth`. CLI: device grant (RFC 8628), or PKCE with a loopback redirect `http://127.0.0.1:<port>/callback`.
- The client keeps the refresh token and gets a new access token before each session login.

## HTTP

All requests need `Authorization: Bearer <session>`, except `GET /health`, `GET /auth/config`, `POST /pair`, `POST /auth/challenge` and `POST /auth/login`. An unknown or expired session gives `401`.

- `GET /health` -> `200 ok`.
- `GET /auth/config` -> `{"methods": ["device_key", "oidc"], "oidc": {"issuer", "client_id", "scopes"} | null}`. Only enabled methods are listed.
- `POST /pair` body `{"code": string, "name": string, "pubkey": b64}` -> `{"device_id"}`. `400` for a bad public key. `403` for a wrong or expired code. `404` when `device_key` is off. The code is one-time and valid for `OBSINK_PAIRING_TTL_SECS` (default 900 s). The server prints a fresh code at start and via `obsink-server pairing-code`.
- `POST /auth/challenge` body `{"device_id"}` -> `{"nonce": b64}`. `404` when `device_key` is off.
- `POST /auth/login` body `{"method": "device_key", "device_id", "nonce", "sig"}` or `{"method": "oidc", "access_token", "device_id", "name"}` -> `{"session", "expires"}`, or `401`.
- `GET /vault` -> `{"initialized": bool, "salt": b64|null, "kdf": {"opslimit": n, "memlimit": n}|null, "key_check": b64|null}`.
- `PUT /vault` body `{"salt", "kdf", "key_check"}` -> `204`; `409` if already initialised.
- `PUT /blob/<hash>` -> `204`. `400` if `<hash>` is not 64 lowercase hex chars, or if SHA-256 of the body differs from `<hash>`. The body limit is 256 MiB (`MAX_BLOB_BYTES` in `protocol/src/http.rs`), sealed size.
- `GET /blob/<hash>` -> bytes or `404`. `HEAD /blob/<hash>` -> `200` only when the file length equals the recorded size, else `404`. Both give `400` for a `<hash>` that is not 64 lowercase hex chars.
- `GET /index?after=<rev>` -> `{"rev": n, "entries": [Entry]}`.

## Index entry

```
Entry {
  file: string,
  type: "note" | "canvas" | "data" | "blob" | "config",
  path_key: string,
  meta: b64,
  blob: string | null,
  deleted: bool,
  rev: number          // assigned by the server, strictly increasing
}
```

`meta` is encrypted client data: a JSON object with `path` and, from the plugin, `dev` (the name of the device that sent the entry). `blob` is set only for `type = blob`. An `index_put` whose `blob` was never uploaded gets `error` (`blob not uploaded`). Last write wins by server arrival order. An `index_put` whose `path_key` is held by a different non-deleted file is rejected with `path_conflict`.

The `type` of a file ID can change from `blob` to `note`, `canvas`, `data` or `config`, from each of these to `blob`, and from `data` to `config`. All other type changes get `error` (`type is immutable`). A client that changes the type keeps the ID:

- To `blob`: upload the blob, then send the entry.
- From `blob`: pull the doc of the ID, apply the file content as a diff, push, then send the entry.
- `data` to `config`: send the entry.

A client that gets a new type for a known ID writes the new content. A local edit that it has not sent stays as a conflict copy.

## WebSocket `/ws`

First client frame must be `auth`. The server closes the socket on a bad session.

Session refresh: about 60 s before `expires` the client logs in again over HTTP and sends `reauth` with the new session on the open socket. The server answers `reauthed` and keeps the connection. The new session must belong to the same device and the same login method. If the session expires without a `reauth`, the server closes the socket. The server also closes the socket at the next frame after the device is revoked, and when a client falls behind on broadcast events.

Client to server:

| `t` | fields | reply |
|---|---|---|
| `auth` | `session` | `ready {rev, epoch}` |
| `reauth` | `session` | `reauthed {expires}` |
| `pull` | `doc`, `after` | optional `snapshot`, then `update`* then `synced` |
| `push` | `id`, `doc`, `data` | `ack {id, doc, seq}` |
| `snapshot` | `id`, `doc`, `upto`, `data` | `ack {id, doc, seq: upto}` |
| `versions` | `id`, `doc` | `versions {id, doc, list: [{upto, created, size}]}` |
| `get_snapshot` | `id`, `doc`, `upto` | `snapshot_data {id, doc, upto, data}` or `error` |
| `blob_versions` | `id`, `file` | `blob_versions {id, file, list: [{rev, blob, meta, created, size}]}`, newest first |
| `index_pull` | `after` | `index {entries, rev}` |
| `index_put` | `id`, `entry` | `ack {id, rev}` or `reject {id, reason, file}` |
| `audit_put` | `id`, `kind`, `payload` | `ack {id}` or `error` |
| `audit_pull` | `id`, `after`, `limit` | `audit {id, rows, devices}` |
| `awareness` | `data` | none |
| `ping` | none | `pong` |

`blob_versions` lists the older and current blobs of one file, also when the file is deleted. Only blobs that the server still holds are listed. The client downloads a listed blob with `GET` on the blob route.

`epoch` is 16 random hex characters in the `vault` table. The server creates it on first start. `obsink-server restore <backup-dir>` replaces the database and blobs with the backup and sets a new `epoch`. A database file copied back by hand does not change the `epoch`. A client stores the last `epoch` it saw. If the stored `epoch` differs from the received one, the client sets its index rev to 0 and pulls the whole index again. Then it queues the local files that the index does not have, as new files, and sends its local deletes again.

Server to client (unsolicited): `update {doc, seq, data}`, `index_entry {entry}`, `awareness {from, data}`. `from` is the session device of the sender.

`seq` is per doc, starts at 1, strictly increasing, assigned by the server. A client persists the highest `seq` it has applied per doc and sends it as `after` on reconnect. The server answers `pull` with the latest snapshot when `after < snapshot.upto`, followed by every update with `seq > max(after, snapshot.upto)`.

## Audit log

The server keeps one append-only `audit` table. Each row has `id`, `time` (Unix seconds), `device`, `kind`, `doc`, `seq`, `size` and `payload`. The server sets `device` from the session and `time` from its clock. A client cannot set or delete either.

- Server rows have no `payload`: `push`, `snapshot`, `index_put`, `path_conflict`, `blob_put`, `pair`, `connect`, `disconnect`, `auth_ok`, `auth_fail`, `nonce_reuse`, `reauth_fail`, `oversize`, `revoke`. `doc` is a doc ID, file ID or blob hash. `seq` and `size` are set where they apply.
- Client rows come from `audit_put {id, kind, payload}`. `kind` is one of `conflict`, `rename`, `delete`, `restore`, `compact`, `error`, `resync`. Any other kind gets `error`. `payload` is base64 of an envelope with kind `audit` and ID `audit`. It is at most 4096 bytes after decoding. The sealed plaintext is a JSON object with the optional keys `path`, `doc`, `seq`, `upto`, `other`, `message` and `app`. `other` is the file ID of the other file in a conflict. A reader finds the other device from the latest `index_put` row of that file.
- `audit_pull` returns the newest `limit` rows (at most `OBSINK_AUDIT_MAX_PAGE`, default 5000) with `id > after`, oldest first, and `devices: [{id, name}]`.
- The server deletes rows older than `OBSINK_AUDIT_RETENTION_DAYS` and all but the newest `OBSINK_AUDIT_MAX_ROWS`.

## State vectors with encrypted updates

The server cannot read state vectors. Each client keeps, per doc, the Yjs state vector it had when everything local was acknowledged by the server and everything from the server was applied (`ackedSV`). On reconnect it sends `Y.encodeStateAsUpdate(doc, ackedSV)` as one `push` and `pull`s from its cursor. Yjs updates are idempotent, so duplicates are harmless.

A client writes a key of a JSON, YAML or config Y.Map only when the new value differs from the stored value (deep equality, key order ignored, an array is one value). Two clients that write the same value to the same key cause no update.

## Compaction

A client that has applied all updates up to `seq = N` encodes the full doc state and sends `snapshot {upto: N}`. The server stores it, deletes updates with `seq <= N`, and keeps the newest `snapshot_retention` snapshots (default 20) for version history. A snapshot with `upto` lower than or equal to the current latest is ignored. An `upto` below 1 or above the doc `seq` gets `error`.

## Settings file (`vectors/settings.json`)

`<config folder>/obsink-settings.json` is a synced `config` file. It holds one JSON object.

| Key | Type | Default |
|---|---|---|
| `largeFileLimitMiB` | integer, 1 to 255 | 10 |
| `allowlist` | array of allowlist patterns | `DEFAULT_ALLOWLIST` in `src/settings.rs` |
| `massDelete` | object with `fileCount`, `percentMinFiles` (integers from 0) and `percent` (integer, 0 to 100) | 20, 5, 25. Vectors: `vectors/mass_delete.json` |

- A missing key has its default. A missing file means all defaults. No client creates the file; the plugin writes it when the user changes a synced setting.
- One invalid key makes the whole file invalid. A client then keeps the last valid values, or the defaults when it read no valid file since start.
- Unknown keys stay in the file on save.

## Encryption envelope (`vectors/crypto.json`)

`envelope = 0x01 || nonce(24) || XChaCha20-Poly1305-IETF(key, nonce, plaintext, aad)`. The AAD is the ASCII string `kind:id` where kind is `update`, `snapshot`, `blob`, `meta`, `awareness` or `audit`, and id is the doc ID, file ID, or empty.
The size of `nonce` and of the tag come from `protocol/src/envelope.rs` and `plugin/src/protocol-constants.ts`.
Key: Argon2id (libsodium `crypto_pwhash`, `ALG_ARGON2ID13`) of the passphrase with the vault salt gives a 32-byte master key. Subkeys come from `crypto_kdf_derive_from_key(32, id, "obsinkv1", master)`: id 1 content key, id 2 path-key key.
`key_check` is the envelope of the ASCII text `obsink-key-check` with AAD `meta:key_check`.
