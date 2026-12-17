# Development

Node.js requirements and scripts live in `package.json`. `npm run check:quality` verifies compiler options, source coverage, formatter ownership, test isolation and directive authorization. See the [adoption evidence and quality exceptions](https://github.com/fitchmultz/pi-subagents/blob/main/docs/quality-exceptions.md).

The supported `./intercom-client` export exposes a `development` types condition pointing at `./src/intercom-client.ts` so cold lint and typechecks run without a prior build. `npm run smoke:package` checks both consumer fixtures against the emitted default `.d.ts` export with library checking enabled, then runs the external client against an isolated broker.

## Local checks and fork qualification

Use a dedicated worktree and the committed npm lockfile (`npm ci`). Run narrow owner-boundary tests locally via `scripts/run-tests.mjs`; full `npm run ci` (including package/install smokes and full integration suites) runs in hosted CI.

Bare `@earendil-works/*` and `typebox` imports resolve to the lockfile's official Pi packages by default. `npm run test:fork` (optional `-- <file>` and `--fork-dir <path>` or `PI_FORK_DIR`) redirects `@earendil-works/pi-*` and `typebox` to the installed Fitch Pi build (`pi --build-info`) without modifying `node_modules`.

Native Intercom replay and its restart processes use `PI_PACKAGE_DIR`, which the fork runner and hosted checks set to the selected coding-agent package. For a direct replay, point it at a built package directory or leave it unset to use the checkout's SDK.

`npm run build` stages into a process-owned directory before replacing `dist`, preserving the last complete `.previous` tree if a build fails without promoting stale backups across concurrent publishers.

## Native Android/Termux

- Use app-private storage, not `/sdcard`.
- Android ARM64 checkouts with development dependencies use TypeScript's npm compiler. Without it, or on other Android architectures, provide a native `tsgo` on `PATH` for source builds. The prebuilt npm tarball needs no compiler.
- Default broker and observation sockets use `$PREFIX/tmp` on Termux (falling back to `os.tmpdir()`), keeping paths within the 100-byte Unix-domain socket limit.
- Android process-reuse checks compare native elapsed age against a saved monotonic bound qualified by boot ID and time namespace; legacy records without clock evidence fail closed.
- Because `tsrs` publishes no Android binary, type-aware Oxlint runs on macOS/Linux and in hosted CI.

## Isolation invariants

- Every test or smoke broker must set a short, fixture-owned `PI_INTERCOM_RUNTIME_DIR` and clean up owned processes and temp paths on failure or signal cancellation; never start or delete `/tmp/pi-intercom-<uid>`.
- Production-only installs must resolve the selected host's SDK and TypeBox rather than shadowing them with devDependencies; `npm run smoke:package` exercises the packed entry through the real Pi loader and a native child session.
- `node scripts/measure-size.mjs` reports production source, script, and schema line/byte counts for visibility (no threshold enforced).
