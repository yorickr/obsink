# CLI build report

Built:

- `cli/` crate, binary `obsink`, lib plus bin. Modules: `crypto`, `paths`, `classify`, `models`, `codec`, `transport`, `engine`, `watcher`, `fs`, `store`, `commands`, `config`.
- Commands: `pair`, `unlock`, `sync [--once] [--yes] [--allow-mass-delete]`, `status`, `history`, `restore`. Exit codes 0 to 4.
- Engine: one actor task. Index pull, scan, push, pull, live mode, reconnect with backoff, ping and pong, compaction, snapshots, blobs with a memory budget, conflicts, rename detection, safety scan every 30 s.
- Safety: first-run summary, mass-delete guard, missing and empty root guard, path checks, symlink skip, lock file, 50 MB doc limit.
- State: SQLite (bundled, WAL) with `files`, `docs`, `meta`, `pending`, `dirs`, and a schema version check.
- Crypto: pure Rust (`argon2`, `chacha20poly1305`, `blake2`). All libsodium vectors pass. No `libsodium-sys`.
- YAML: `yaml-splice` keeps comments and layout. It does not copy the plugin's restyling of untouched lines.
- Docs and examples: `cli/README.md`, root `README.md`, `docker/Dockerfile.cli`, `docker/compose.cli.yaml`, `docker/obsink-cli-entrypoint.sh`, systemd unit in `cli/README.md`.
- Vectors: `protocol/vectors/models.json` (from plugin code), `rust-models.json` (from Rust), `plugin/scripts/gen-model-vectors.mjs`.
- Tests: `cli/tests/vectors.rs`, `cli/tests/integration.rs` (20 tests), `plugin/test/rust-vectors.test.ts`, `plugin/test/cli-interop.test.ts`.

Not built:

- The `id@version` plugin pin list (out of scope in the prompt).
- CI entries. The repo has no CI config. `mise.toml` has no tasks.
- A fully static release binary on glibc. The Docker image is static (musl).

Protocol gaps (not fixed):

- Blobs are one envelope. No chunking. A transfer holds the whole file in memory once. The server buffers the whole PUT body.
- No client-side blob size limit. Only `OBSINK_MAX_BLOB_MB` on the server.
- Same-path JSON on both sides: the disk file is applied as a whole edit, so keys missing from it are removed. This is the plugin's behaviour. The README line "merge by key" overstates it.
- The plugin fetches a new attachment only when a note links to it. The CLI downloads all.

Choices that differ from the prompt text:

- The 25 percent rule of the mass-delete guard applies only above 5 files.
- A new file that does not parse (invalid JSON or YAML) is not created in the vault until it parses.
- Pushes send `encode_state_as_update(doc, ackedSV)` every time, so an earlier failed push cannot be lost.
- The Yjs client ID is stored per device, so `ackedSV` stays correct after a restart.

Results:

- `cargo test`: 27 unit, 5 vector, 20 integration tests pass.
- `plugin npm test`: 91 tests pass.
- `cargo clippy --all-targets -- -D warnings` and `cargo fmt --check` pass.
- Live edit latency about 0.54 s each way.
- 100 MB attachment: peak memory under 330 MB on upload and download.
- `docker build -f docker/Dockerfile.cli .` succeeds.

Commands run:

```
cd cli && cargo test
cd cli && cargo clippy --all-targets -- -D warnings
cd cli && cargo fmt --check
cd cli && cargo build --release
cd plugin && node scripts/gen-model-vectors.mjs
cd cli && OBSINK_WRITE_VECTORS=1 cargo test --test vectors write_rust
cd plugin && npx vitest run
docker build -f docker/Dockerfile.cli .
```
