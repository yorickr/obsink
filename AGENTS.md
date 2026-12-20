# Obsink development

Read `CONTRIBUTING.md` first. It has the layout, the tests, the vector commands and the manual checks. `README.md` and `docs/README.md` index the docs.

## Agent rules

- Follow `docs/naming.md`.
- Never edit a released migration. A schema change is a new migration.
- Run `mise run lint` before you commit work.
- Docs have no code names (file, function and type names) and no line numbers. Describe the behavior. The exception is `docs/reference/internals.md`, which holds exact data details. After you implement a feature or a fix, find the docs that mention the changed behavior, and correct the parts that are out of date.

## Shared test support

- `protocol/src/testkit.rs` (feature `testkit`): `ServerProc`, `Issuer`, `oidc_env`, `workspace_target`, `build_if_missing`, and the vector helpers `load_vector`, `vector_path`, `jstr`.
- `plugin/test/support/`: `useCluster()` (`cluster.ts`) starts a server for each test. `startCli()` is in `cli.ts`. `ensureBinaries` in `binaries.ts` builds the server, the CLI and the mock issuer when one is missing.
