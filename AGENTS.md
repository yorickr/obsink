# Obsink development

The toolchain versions are pinned in `mise.toml`.

## Layout

- `protocol/`: shared Rust crate (`obsink-protocol`) and `PROTOCOL.md`. `protocol/vectors/` holds the vectors shared with the plugin. `protocol/src/testkit.rs` (feature `testkit`) is the shared test support: `ServerProc`, `Issuer`, `oidc_env`, `workspace_target`, `build_if_missing`, and the vector helpers `load_vector`, `vector_path`, `jstr`.
- `server/`: Rust crate `obsink-server`. Integration tests are one test binary in `server/tests/integration/` (`common.rs` and one module per topic).
- `cli/`: Rust crate `obsink`. Integration tests are one test binary in `cli/tests/integration/` (`common.rs` and one module per topic).
- `plugin/`: Obsidian plugin in TypeScript. Tests are in `plugin/test/`. Shared test code is in `plugin/test/support/`: `useCluster()` (`cluster.ts`) starts a server for each test, `startCli()` is in `cli.ts`.
- `docker/`: compose files, Dockerfile, Caddyfile, OIDC seed script.
- `docs/`: `architecture.md`, `flows/`, `security/`.

Follow `docs/naming.md`.

Never edit a released migration. A schema change is a new migration.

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

Run linting (`mise run lint`) before you commit work.

The three Rust crates are one Cargo workspace with one `Cargo.lock` and one `target/` at the repo root. Run the `cargo` commands from the repo root; add `-p obsink-protocol`, `-p obsink-server` or `-p obsink` to test one crate.

Plugin and CLI tests start the real server and CLI binaries. `server/examples/mock_issuer.rs` is the mock OIDC issuer for all three parts (`cargo build --examples`). `protocol/vectors/*.json` are shared between Rust and TypeScript, so a change to a format needs regenerated vectors.

Regenerate the cross-implementation vectors:

```
cd plugin && node scripts/gen-model-vectors.mjs
cd plugin && node scripts/gen-crypto-vectors.mjs
cd cli && OBSINK_WRITE_VECTORS=1 cargo test --test vectors write_rust
cd protocol && OBSINK_WRITE_VECTORS=1 cargo test --test auth_vectors write_auth
cd protocol && OBSINK_WRITE_VECTORS=1 cargo test --test ts_constants write_ts_constants
```

The plugin tests need the server binary, the CLI binary and the mock issuer. If one is missing, they build all of them together (`ensureBinaries` in `plugin/test/support/binaries.ts`). Set `OBSINK_SERVER_BIN` to use another binary (default `target/debug/obsink-server`). The CLI interop test needs the CLI binary. It runs `cargo build -p obsink` in the repo root if `target/debug/obsink` is missing. Set `OBSINK_CLI_BIN` to use another binary (default `target/debug/obsink`).

## Docs

Never write line numbers in docs (`file.rs:123`). Name the file and the function or type.

After you implement a feature or a fix, find the docs that mention the changed code or behavior, and correct the parts that are out of date.
