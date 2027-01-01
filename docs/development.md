# Development

Node.js 26.13.1+ is the supported runtime; Node.js 24 is unguaranteed and best-effort only. Node.js requirements and scripts live in `package.json`. `npm run check:quality` verifies compiler options, source coverage, formatter ownership, test isolation and directive authorization. See [.fitchhub/standards-record.json](https://github.com/fitchmultz/pi-subagents/blob/main/.fitchhub/standards-record.json) for pinned standards and standing waivers, and [quality exceptions](https://github.com/fitchmultz/pi-subagents/blob/main/docs/quality-exceptions.md) for opt-in `QX-*` directive contracts.

The supported `./intercom-client` and `./durable` exports expose `development` types conditions pointing at `./src/intercom-client.ts` and `./src/durable/index.ts` so cold lint and typechecks run without a prior build. `npm run smoke:package` typechecks the `./intercom-client` and `./durable` consumer fixtures against their emitted `.d.ts` exports with library checking enabled, then runs the external client against an isolated broker.

## Local checks and fork qualification

Use a dedicated worktree and the committed npm lockfile (`npm ci --ignore-scripts`, then `npm run build`). Follow [Agentic Engineering Baseline v1.9](https://fitchhub.com/standards/agent-baseline/v1.9.md) and [Strict Oxlint and Oxfmt v6.5](https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md) (pinned in `.fitchhub/standards-record.json`). Run narrow owner-boundary tests locally via `scripts/run-tests.mjs`; full `npm run ci` (including package/install smokes and full integration suites) runs in hosted CI.

`npm run check:shell` requires ShellCheck and actionlint on `PATH` (on macOS, `brew install shellcheck actionlint`). Static CI and `scripts/linux-smoke.sh` install [checksum-verified Linux binaries](../.github/scripts/install-linux-linters.mjs) in `node_modules/.bin` after npm setup. The Docker smoke checks committed `HEAD`; run `bash scripts/linux-smoke.sh --help` for archive and image requirements.

Bare `@earendil-works/*` and `typebox` imports resolve to the lockfile's official Pi packages by default. `npm run test:fork` (optional `-- <file>` and `--fork-dir <path>` or `PI_FORK_DIR`) redirects `@earendil-works/pi-*` and `typebox` to the installed Fitch Pi build (`pi --build-info`) without modifying `node_modules`.

Native Intercom replay and its restart processes use `PI_PACKAGE_DIR`, which the fork runner and hosted checks set to the selected coding-agent package. For a direct replay, point it at a built package directory or leave it unset to use the checkout's SDK.

`npm run build` runs `tsconfig.build.json` type-checked by default and stages into a process-owned directory before replacing `dist`, preserving the last complete `.previous` tree if a build fails without promoting stale backups across concurrent publishers. Only source installs without dev dependencies use `--no-check`. Qualification compares the entire resulting `dist` tree with the checked build. Package smoke tests check both default and development exports from an isolated npm consumer without repository path aliases.

### 6-cell compatibility matrix

Qualify the package across the 2x3 host matrix: Official Pi (`earendil-works/pi`) and Fitch Pi (`fitchmultz/pi`), each tested in base, `+ @earendil-works/pi-durable`, and `+ @earendil-works/pi-roam` configurations. Both upstream `earendil-works/pi` and the `fitchmultz/pi` fork ship their own matching `@earendil-works/pi-durable` and `@earendil-works/pi-roam` packages:

1. Official Pi (`earendil-works/pi`), base
2. Fitch Pi (`fitchmultz/pi`), base
3. Official Pi (`earendil-works/pi`) `+ @earendil-works/pi-durable`
4. Fitch Pi (`fitchmultz/pi`) `+ @earendil-works/pi-durable`
5. Official Pi (`earendil-works/pi`) `+ @earendil-works/pi-roam`
6. Fitch Pi (`fitchmultz/pi`) `+ @earendil-works/pi-roam`

Use these checks together to cover the matrix:

- `npm run test:unit`: runs the unit suite against the lockfile's official Pi packages, including coding-agent compatibility and Durable/Roam engine contract tests.
- `npm run test:integration`: runs the process, broker, and native session tests. To reproduce one CI shard, run `npm run test:unit -- --shard 1/3` and `npm run test:integration -- --shard 1/3` with the same shard number. CI distributes each suite by file across three jobs per host and runs package and install checks separately.
- `npm run test:fork`: runs the unit suite against the installed Fitch Pi build (`pi --build-info`, or `--fork-dir <path>` / `PI_FORK_DIR`) without mutating `node_modules`.
- `npm run smoke:package`: packs and installs the package without development dependencies, verifies the manifest and the `./intercom-client` and `./durable` declarations, checks host SDK identity, and executes a native child session with an isolated broker.
- `node scripts/verify-6cell-matrix.mjs`: runs end-to-end verification across all six real host and companion cells against a checkout or packed tarball (`--cells 1,2,3,4,5,6`, `--target <path>`, `--pack`, `--hosts-dir <path>`, `--fork-dir <path>`, `--json`, and `--keep-temp`).

## Native Android/Termux

- Use app-private storage, not `/sdcard`.
- Android ARM64 checkouts with development dependencies use TypeScript's npm compiler. Without it, or on other Android architectures, provide a native `tsgo` on `PATH` for source builds. The prebuilt npm tarball needs no compiler.
- Default broker and observation sockets use `$PREFIX/tmp` on Termux (falling back to `os.tmpdir()`), keeping paths within the 100-byte Unix-domain socket limit.
- On Android, a valid saved [kernel boot ID](https://docs.kernel.org/admin-guide/sysctl/kernel.html#random) that differs from the current boot ID proves the attachment owner is gone. Same-boot process-reuse checks still compare native elapsed age against a saved monotonic bound in the same time namespace; legacy records without clock evidence fail closed.
- `npm run lint` requires `tsrs-lint` and fails if its native backend is missing. Because `tsrs` publishes no Android binary, run type-aware lint on macOS/Linux or in hosted CI. Syntax-only lint does not qualify.

## Isolation invariants

- Every test or smoke broker must set a short, fixture-owned `PI_INTERCOM_RUNTIME_DIR` and clean up owned processes and temp paths on failure or signal cancellation; never start or delete `/tmp/pi-intercom-<uid>`.
- Production-only installs must resolve the selected host's SDK and TypeBox rather than shadowing them with devDependencies; `npm run smoke:package` exercises the packed entry through the real Pi loader and a native child session.

## Completion receipts

Pi's native session journal is authoritative. A warm receipt index scans and validates
only the appended, newline-published journal records before updating its in-memory
watermark. The optional `.agent-completions.json` cache is written on a seed or rebuild,
not on appends. A cold reader uses it only for the exact journal stamp it describes;
otherwise it scans the native journal and rebuilds the cache.

External harness owners keep `<harness>-receipts.json` as their durable receipt
store. Different installed versions can reuse the same owner directory, so each
commit must be readable by an older runtime even if the current owner crashes.

## Posthorse steering budget

Completion watches route file hints to the attempts that depend on those paths, including
continuations sharing a conversation directory. Observer-only activity updates do not refresh
completion facts. Recovery probes check watched identities, file changes, and remote actor
births. A scan that sees the owner directory change also checks its watch identity, even when
the owner is idle and has no recovery probe.

Ordinary wakes reconcile the affected runs. Settlement after a completion turn uses the same
incremental path when no reports are deferred and no watchdog check is due. On an ordinary
continuing turn, `turn_end` checks pending result stamps before Pi drains steering. Only changed
or already invalidated runs need to be reread, and deferred reports reuse the same admission
budget. Explicit delivery scans, the committed in-run threshold rollover, and watchdog checks
verify pending runs so an already saved result wins even before its watch callback. Report output
is read only as the ordered delivery wave reaches it.

In native coding-agent sessions, Posthorse and pi-subagents use the synchronous Pi event
`pi-posthorse:steering-budget`. Posthorse announces `{ type: "ready", sessionId }` at `session_start`,
then emits `{ type: "turn_end", sessionId, boundary?, remainingTokens? }` once per completed,
non-aborted turn. The subscription belongs to one session. On a shared SDK bus, startup `owns`
and the assistant's `messageEntryId` distinguish sessions even when their headers were copied.
Either extension can run first. A later publisher can lend its latest preview synchronously via
`withPreview`; the receiver keeps only the resulting measurements.

`boundary` identifies an explicit or threshold rollover. `remainingTokens` is net of reserve
and eligible pending input. Each subsequent scan spends only bytes not already priced.
A tagged draft with unknown room uses the unknown-capacity fallback, debiting eligible
pending input rather than using outgoing usage. Pi reports unknown usage just after compaction,
so `matches` checks the committed summary and retention
anchor before carrying the estimate forward. A changed projection supersedes the draft.

Ordinary turns retain provider measurements for unchanged input, price queued non-report steering
at `turn_end` for the active model, and update the cost of any edited tail. Once an assistant
reply is journaled, its usage releases consumed report debits. Neither that nor another cut grants a second
progress allowance within the same run. For a committed native threshold cut within a foreground run
(in-run, pre-prompt, post-run, or routed preflight), Fitch Pi exposes `SessionCompactEvent.beforeRequest`,
which runs once synchronously at real provider admission after awaited `session_compact`, `turn_start`,
and request preflight handlers with the remaining eligible unappended steering and model-aware
`remainingTokens` net of reserve and committed media/input. The completion coordinator registers on
that gate without timers, preserves any already journaled or still-queued report debit across
repeated cuts, and runs a synchronous `verifyPending` scan so ready child reports enter FIFO after
earlier eligible input; if the run makes no further request, normal settlement wakes from idle.
Without `beforeRequest`, the coordinator uses older Fitch Pi previews when available, or falls
back to its `turn_end` snapshot for in-run cuts and the first visible starting message for new
runs on official Pi. Manual cuts and overflow retries retain their existing deferral.
Pi still owns steering order and which queued messages enter each
request.

## Standards and workflow gates

- `npm run check:size` (`scripts/check-size.sh`): enforces Baseline v1.9 raw-byte and physical-line ceilings across tracked sources, honoring finite `sizeOverrides` in `.fitchhub/standards-record.json`.
- `npm run check:waivers` (`scripts/check-waivers.mjs --probe`): validates `.fitchhub/standards-record.json` and fails on invalid records, expired waivers, orphaned scopes, or resolved standing waivers.
- `npm run check:workflow-pins` (`scripts/check-workflow-pins.mjs`): enforces commit-SHA pinning on external GitHub Actions and validates first-party reusable workflow callers against policy.
