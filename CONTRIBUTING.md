# Contributing

Read the [docs index](docs/README.md) and the [overview](docs/concepts/overview.md) first. The [glossary](GLOSSARY.md) explains the words. The toolchain versions are in `mise.toml`.

## Layout

- `protocol/`: the shared Rust crate and `PROTOCOL.md`. `protocol/vectors/` holds the test vectors that Rust and the plugin share. Its `testkit` feature has shared test support.
- `server/`: the Rust server. Its integration tests are one test binary in `server/tests/integration/`, with one module for each topic.
- `cli/`: the Rust command-line client. Its integration tests are one test binary in `cli/tests/integration/`.
- `plugin/`: the Obsidian plugin in TypeScript. Tests are in `plugin/test/`. Shared test code is in `plugin/test/support/`.
- `docker/`: compose files, Dockerfile, Caddyfile and the OIDC seed script.
- `docs/`: the documentation.

The three Rust crates are one Cargo workspace with one `Cargo.lock` and one `target/` at the repo root. Run `cargo` from the repo root. Add `-p obsink-protocol`, `-p obsink-server` or `-p obsink` to test one crate.

Naming rules: [docs/naming.md](docs/naming.md).

Never edit a released migration. A schema change is a new migration.

## Tests

```
cargo test --workspace --features obsink-protocol/testkit
cd plugin && npm install && npm test
```

Run linting before you commit:

```
mise run lint
```

This also checks the links in the docs.

One server test (`docs::` in `server/tests/integration`) compares the server settings with `docs/reference/configuration.md`.

Plugin and CLI tests start the real server and CLI binaries. The mock OIDC issuer is an example program of the server (`cargo build --examples`). It serves all three parts.

The plugin tests need the server binary, the CLI binary and the mock issuer. If one is missing, the test setup builds all of them together. Set `OBSINK_SERVER_BIN` to use another server binary (default `target/debug/obsink-server`). Set `OBSINK_CLI_BIN` to use another CLI binary (default `target/debug/obsink`).

### Regenerate the vectors

`protocol/vectors/*.json` are shared between Rust and TypeScript. A change to a format needs new vectors. `merge.json` is written by hand: it holds the merge decisions that the plugin and the CLI must make alike. `remote-delete.json` is also written by hand, for the remote delete decisions. `attachment.json` is written by hand too, for the attachment decisions and the rename decisions.

```
cd plugin && node scripts/gen-model-vectors.mjs
cd plugin && node scripts/gen-crypto-vectors.mjs
cd cli && OBSINK_WRITE_VECTORS=1 cargo test --test vectors write_rust
cd protocol && OBSINK_WRITE_VECTORS=1 cargo test --test auth_vectors write_auth
cd protocol && OBSINK_WRITE_VECTORS=1 cargo test --test ts_constants write_ts_constants
```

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

`mise run backend` starts the server with Pocket ID as a local IdP.

1. Start the backend:
   ```
   mise run backend
   ```
   The seed script makes the public client `obsink` and the user `dev` in Pocket ID. It writes the `sub` of `dev` to `docker/oidc.env`. It prints a one-time login link for `dev`, valid for 1 hour.
2. Open the link to log in to Pocket ID as `dev`. For a new link, run `docker/oidc-seed.sh`.
3. CLI:
   ```
   mise run cli login --server http://127.0.0.1:8787 --name laptop
   mise run cli unlock
   mise run cli sync ./vault
   ```
   If the IdP supports the device grant, `login` prints a URL and a code. Open the URL in the browser where `dev` is logged in, and approve the code. Otherwise `login` opens a browser and waits for a callback on a local port.
4. Plugin: enter the server URL `http://127.0.0.1:8787` and press "Log in with localhost:1411".
5. Stop the backend: `mise run backend:down`. The Pocket ID data stays in the `pocket-id-data` volume.

The server shares the network of Pocket ID, so the issuer URL `http://localhost:1411` is the same in the container and in the browser. Caddy cannot reach the server in this setup.

## Docs

- Docs have no code names (file, function and type names) and no line numbers. Describe the behavior. Put exact data details in [Internals](docs/reference/internals.md).
- Write in simple technical English. Each concept page starts with a plain summary.
- After you implement a feature or a fix, find the docs that mention the changed behavior, and correct the parts that are out of date.
