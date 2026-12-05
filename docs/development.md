# Development

Node.js 24.22.3 (24.x) or 26.13.1 and newer is required.

The supported Intercom client's package export uses emitted declarations for consumers.
The repository's native `development` type condition points at its TypeScript source so
cold lint and type checks do not require a prior build. Packed-consumer checks compile
against the default declaration export without that condition or private path aliases.

Use a dedicated worktree, the committed npm lockfile, and a ready-for-review PR.
Never edit source or tests while checks run in that checkout. Do not modify an
active installed copy or reload the user's sessions to test a candidate.

```bash
npm ci
npm run lint
npm run format:check
npm run typecheck
```

Run narrow owner-boundary tests locally through `scripts/run-tests.mjs`. Full
`npm run ci` belongs in hosted CI and includes package/install smokes and the
complete suites. Keep the strict Oxlint/Oxfmt rules; see [code quality](code-quality.md).

Bare `@earendil-works/*` and `typebox` imports default to the lockfile's official
Pi dependencies (unless a test reads an inherited `PI_PACKAGE_DIR`). Use
`npm run test:fork` to run the unit suite against Fitch Pi without changing
`node_modules`, redirecting `@earendil-works/pi-*` and `typebox` to the fork build.
To run one file, use
`npm run test:fork -- test/unit/lazy-factory-startup.test.ts`.
The runner uses the Fitch Pi installation reported by `pi --build-info`.
To select a different build, pass `--fork-dir <path>` after `--` or set
`PI_FORK_DIR` to a built Fitch Pi checkout or its `pi-coding-agent` package directory.
Full fork integration qualification belongs to `npm run check:compat` and hosted CI.

Builds compile into process-owned staging before replacing `dist`. If a publisher
exits after retiring the previous build, later builds preserve its complete
`.previous` tree until a new complete build publishes. A failed build reports
the retained recovery paths. Recovery never promotes an older backup into a
concurrent publisher's retirement gap or reaps live or uncertain owners.

## Native Android/Termux

Use app-private storage, not Android's shared `/sdcard` filesystem. No Termux app
patch, privileged access, or Android security-policy change is required.

TypeScript 7.0.2 does not publish its Android ARM64 npm compiler package. Source
installs, `build`, and `typecheck` therefore use an Android-native `tsgo` on PATH;
other platforms keep using the committed npm TypeScript version. Install a native
build from Microsoft's maintained [TypeScript source](https://github.com/microsoft/typescript-go)
with Android support. A Linux ARM64 binary is not an Android substitute. The
prebuilt npm package needs no compiler.

The package uses Termux's shared `$PREFIX/tmp` for its default broker and
observation endpoints, independently of individual sessions' HOME or TMPDIR.
Other Android environments without PREFIX use Node's native temporary directory.
Tests keep their isolated sockets short enough for the same 100-byte path limit.

Android process-reuse checks compare native elapsed age with a saved monotonic
bound, qualified by the real boot ID and time namespace, rather than wall clocks
or `ps` boot-epoch dates. Keep the conservative second/tick allowance and reject
missing or incomparable clock evidence. Legacy records without that evidence
retain fail-closed identity checks; do not bypass unavailable procfs PID-namespace
guards or invent a namespace.

The published Oxlint type-aware backend currently has no Android package. Keep
the canonical lint command and rules intact and obtain its passing evidence in
hosted CI; do not substitute a weakened checker or incompatible Linux executable.

## Runtime qualification

Qualify the latest stable official Pi and the intended fork revision separately.
Record the exact package root, revision/build, Node binary, and executed test
commands. Matching versions do not establish matching runtime behavior.

Production-only installs must resolve the selected host's SDK and TypeBox, not
shadow them with this package's development graph. Exercise the packed single
entry through the real Pi loader and an actual native child session. When release
CI receives a prepared candidate, it verifies the candidate and selected host
identities and exercises that same tarball through the native package smoke.
Native faux providers can test tools, receipts, journals, process lifecycle and
output without paid model calls; they are not live-model evidence.

Real-model acceptance additionally checks that full forked history preserves an
actual earlier delegation result, and that ordinary main/child sessions discover,
message, and read last responses across agent directories under the confirmed
two-level topology. Never publish credentials or private transcripts as evidence.

## npm releases

Main-branch changes that alter the package users install are reconciled into a
patch-version commit. The release App commits it, GitHub-signed, directly onto
`main`. A merge that changes only CI, tests or development tooling ships with the
next release. Release CI then prepares one npm candidate from that version commit
and runs the complete host CI and native package smoke against it. The
qualification receipt binds the candidate, source, host identities and workflow
run before the same archive is published to npm and attached to the matching
GitHub release.

## Isolation and safety

Actor command admission keeps execution separate from native session activity.
Execution is either idle or running with one launch and task. A stopping actor
admits no new Run work. Run, Steer and Stop payloads are action-specific;
guidance always carries a prompt and new Stops always name the actor token.
Historical unbound Stops remain readable and receive stale admission receipts.

Parent attachment keeps one binding through detached, waiting, attaching,
attached and failed phases. Each failed attempt reports its error and retains
its binding and generation. A later start can retry attachment. The existing
shutdown signal closes the owner. Managed readiness can attach only its own
still-current waiting binding. Shutdown joins admitted publication and releases
only matching published ownership, including publication followed by an error.

Parking returns resident, exit-with-parked-authority or exit-after-failed-save.
Both exit outcomes have disposed the native runtime and must exit the actor;
neither permits a second ordinary disposal. Restore tracks unopened, opening
and adopted phases, keeping the exact saved cut with the phase that owns it.

Directory watches distinguish unarmed, armed-to-one-inode and polling-only
availability. Missing paths can be armed later; unsupported or failed native
watches keep the existing polling fallback. Each coalesced Wake has one waiting
owner loop.

Smoke child cleanup treats leader exit and pipe closure separately. Pipe draining
has waiting, draining and closed phases. Closing it cancels its deadlines and
detaches its listeners, so later events cannot restart cleanup.

Every test/smoke broker uses a short, explicit `PI_INTERCOM_RUNTIME_DIR` owned by
the fixture. Do not touch `/tmp/pi-intercom-<uid>` to test namespace behavior on a
workstation with active sessions. Tests for the default path inspect it without
starting or deleting the user's broker. Stop owned processes and remove temporary
resources even on failure or signal cancellation.

Preserve native receipt, cold-crash, shutdown, continuation and broker contracts
at their actual SDK, journal, filesystem or process boundary. Carry distinct
assertions into the keeper before deleting an old test. Feature retirement is not
proof that an unrelated safety assertion can disappear. Expected values must be
independent of production helpers; observe actual readiness/publication before
negative assertions. A sleep does not prove an owner processed its input.

## Size report

`node scripts/measure-size.mjs` prints the lines and bytes of source, production
scripts, generated code and schemas, including new untracked files. Tests are not
counted. The numbers are for visibility: no check enforces a size limit.

[The rebuild evidence](single-agent-rebuild.md) records the baseline, confirmed
design, test-transfer obligations, and exact selected host identities. Update it
with measured final evidence; do not confuse planned gates with passed checks.
