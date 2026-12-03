# Obsink development

The toolchain versions are pinned in `mise.toml`.

## Manual check of both login methods

1. Start the server with device keys and OIDC on:
   ```
   OBSINK_DATA=./data OBSINK_OIDC_ISSUER=<issuer> OBSINK_OIDC_CLIENT_ID=<client id> \
   OBSINK_OIDC_ALLOWED_SUBS=<your sub> ./target/release/obsink-server
   ```
2. Plugin device 1: enter the server URL, enter the pairing code, press "Pair with code", then unlock.
3. Plugin device 2: enter the server URL, press "Log in with <IdP host>", log in in the browser, then unlock.
4. CLI device: `obsink login --server <url>`, follow the printed steps, then `obsink unlock` and `obsink sync ./vault`.
5. Run `obsink-server devices list`. It shows three devices: one `device_key`, two `oidc`.
6. Edit a note on each device. The change shows on the two other devices.

## Local OIDC test with Pocket ID

`mise run backend` starts the server with Pocket ID as a local IdP (`docker/compose.oidc.yaml`).

1. Start the backend:
   ```
   mise run backend
   ```
   `docker/oidc-seed.sh` makes the public client `obsink` and the user `dev` in Pocket ID. It writes the `sub` of `dev` to `docker/oidc.env`. It prints a one-time login link for `dev`, valid for 1 hour.
2. Open the link to log in to Pocket ID as `dev`. For a new link, run `docker/oidc-seed.sh`.
3. CLI:
   ```
   mise run cli login --server http://127.0.0.1:8787 --name laptop
   mise run cli unlock
   mise run cli sync ./vault
   ```
   `login` prints a URL and a code. Open the URL in the browser where `dev` is logged in, and approve the code.
4. Plugin: enter the server URL `http://127.0.0.1:8787` and press "Log in with localhost".
5. Stop the backend: `mise run backend:down`. The Pocket ID data stays in the `pocket-id-data` volume.

The server shares the network of Pocket ID, so the issuer URL `http://localhost:1411` is the same in the container and in the browser. Caddy cannot reach `obsink` in this setup.

## Tests

```
cargo test --workspace --features obsink-protocol/testkit
cd plugin && npm install && npm test
```

The three Rust crates are one Cargo workspace with one `Cargo.lock` and one `target/` at the repo root. Run the `cargo` commands from the repo root; add `-p obsink-protocol`, `-p obsink-server` or `-p obsink` to test one crate.

- `protocol/`: round trip of the frame vectors, index entry checks, and the `auth.json` signature vectors.

- `server/`: unit tests for the database. Integration tests start the real binary and use two `yrs` clients, a reconnect, compaction, blobs, and path conflicts. They also cover the audit log (device and time set by the server, allow list and size limit of `audit_put`, pruning by row cap, no delete by a device, plaintext admin listing), device-key login, nonce reuse and expiry, session expiry and `reauth`, revoke, and OIDC against a mock issuer. Raw-frame tests cover orphan docs, compaction with different `upto`, and the frame size limit. Tests marked `#[ignore]` show known bugs and run with `cargo test -- --ignored`.
- `server/examples/mock_issuer.rs`: a mock OIDC issuer for the tests of all three parts. `cargo build --examples` builds it.
- `plugin/test/models.test.ts`: merge rules for each file type, and the path vectors.
- `plugin/test/crypto.test.ts`: crypto vectors, tamper checks.
- `plugin/test/auth.test.ts`: the `auth.json` signature vectors with WebCrypto.
- `plugin/test/editor.test.ts`: the CodeMirror binding in jsdom.
- `plugin/test/diff.test.ts`: the line diff module.
- `plugin/test/observability.test.ts`: the activity log, the status summary, and the per-file info against the real server.
- `plugin/test/integration.test.ts`: two engines against the real server with encryption. It covers every file type, rename plus edit, reconnect after offline edits, restart from IndexedDB, same-path creation, compaction, history, and a check that the SQLite dump holds no path or content.
- `plugin/test/offline.test.ts`: long-offline devices. Stale disk with fresh client state, delete against offline edits, offline attachment edit, a log of 2,000 updates without a snapshot, blob GC, and OIDC login expiry.
- `plugin/test/recovery.test.ts`: server restored from an old backup, an undecryptable update, lost per-doc IndexedDB databases, a kill around `fs.write`, and suspend and resume during `resync`.
- `plugin/test/hostile-server.test.ts`: vault pin, out-of-range `kdf` and salt, and blob downloads above the size limit.
- `plugin/test/plugins.test.ts`: plugin bundles between two engines. Toggle off, write order with `manifest.json` last, delete with the `removing` hook, delete of a plugin on all devices, delete of a plugin that is off on the other device, a `manifest.json` that does not parse, a refused rollback after a server restore, and a plugin that is always off on one device. Upload of installed plugins: a plugin that does not run here uploads and does not install on the other device, an older version does not upload, a newer version uploads with `manifest.json` last, and the same version with other bytes does not upload. The shared plugin list: install on plugin sync turn-on, "Always off here" and "Always on here", a plugin turned off in `community-plugins.json`, `community-plugins.json` kept off the server, and the first-start list.
- `plugin/test/audit.test.ts`: two engines against the real server. The same conflict reads the same on both and names the other device. Local rename and delete rows, events queued offline, and a check that the SQLite dump holds no path or message.
- `plugin/test/fuzz.test.ts`: concurrent edits. Plain tests for large rewrites, same-path creation, rename cycles, a folder rename with 1,000 files, case-only rename, and array frontmatter. One `fast-check` test runs random operation lists with a fixed seed.

- `cli/`: unit tests for crypto, paths, classification, and the state database. `cli/tests/vectors.rs` decodes the vectors that the plugin code wrote (`protocol/vectors/models.json`). `cli/tests/integration.rs` starts the real server and the real `obsink` binary. It covers all file types, offline edits, rename plus edit, same-path conflicts, kill and restart, the self-write filter, `obsink log` after a same-path conflict, the delete guards, exit codes, the server database check, history and restore, and a 100 MB attachment with a memory limit.
- `plugin/test/rust-vectors.test.ts`: reads the updates that the CLI wrote (`protocol/vectors/rust-models.json`).
- `plugin/test/cli-interop.test.ts`: the plugin engine and the real `obsink` binary sync both ways against one server. `obsink log` shows a conflict that two plugin engines made, and the plugin reads a rename that the CLI logged.

Regenerate the cross-implementation vectors:

```
cd plugin && node scripts/gen-model-vectors.mjs
cd cli && OBSINK_WRITE_VECTORS=1 cargo test --test vectors write_rust
cd protocol && OBSINK_WRITE_VECTORS=1 cargo test --test auth_vectors write_auth
```

The plugin integration test needs the server binary. It runs `cargo build` in the repo root if `target/debug/obsink-server` is missing. Set `OBSINK_SERVER_BIN` to use another binary (default `target/debug/obsink-server`). The CLI interop test needs the CLI binary. It runs `cargo build -p obsink` in the repo root if `target/debug/obsink` is missing. Set `OBSINK_CLI_BIN` to use another binary (default `target/debug/obsink`).

## Docs

Never write line numbers in docs (`file.rs:123`). Name the file and the function or type.

After you implement a feature or a fix, find the docs that mention the changed code or behavior, and correct the parts that are out of date.
