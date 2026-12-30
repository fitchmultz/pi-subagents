# pi-subagents

## Overview

The npm package `@fitchmultz/pi-subagents` loads `dist/index.js`. Official Pi and Fitch Pi ≥1.9.0 own session execution and journals; this extension owns child coordination, observation, and Intercom.

- Actively test Apple Silicon macOS and Linux, and qualify native Android/Termux separately. Windows (`win32`) support is best-effort, without Windows CI or VM testing. If you encounter a Windows issue, please file an issue or open a PR.

## Architecture and code map

- `src/index.ts` wires `src/agent/index.ts` and `src/pi-intercom/index.ts`. Only mains delegate; children also join Intercom.
- Under `src/agent/`: `tool-schemas.ts` → `launch.ts` → `child-runtime.ts`. Follow `storage.ts` and `run-state.ts` for saved state, `completion-coordinator.ts` for delivery, `run-controls.ts` for continuation and stop.
- `src/agent/observe-command.ts` opens the read-only viewer.
- Under `src/pi-intercom/`: `tool-registration.ts` → `outbound.ts` → `broker/` → `inbound.ts` and `inbound-journal.ts`. See `devices.ts` and `bridge.ts` for remote peers; `agy/`, `claude/`, and `codex/` adapt external sessions. `src/intercom-client.ts` is the Node client.

## Documentation map

- Human: [README.md](README.md) for installation and first use. `docs/reference.md` covers the child lifecycle; `docs/intercom.md` and `docs/intercom-bridge.md` cover messaging and migration.
- Agent (runtime): the built-in Pi and MCP tool descriptions in `src/agent/tool-help.ts` explain delegation and messaging. See `docs/reference.md` for run controls and recovery.
- Agent (contributor/explorer): `docs/development.md` and `docs/quality-exceptions.md` for qualification and policy.

## Invariants and gotchas

- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- Keep native receipt, cold-crash, shutdown, continuation, and broker safety contracts at their real SDK, journal, filesystem, or process boundary. Do not add production exports or dependency injection solely for tests.
- Carry distinct assertions into the keeper before deleting an overlapping test; prefer deleting tests whose setup guarantees success over counting them as coverage.
- Expected values must be independent of the code under test. Observe real publication or readiness before checking negative outcomes—a `sleep` does not prove an owner processed input.
- Every test or smoke broker must use a short, fixture-owned `PI_INTERCOM_RUNTIME_DIR`. Never start, mutate, or delete the workstation's live `/tmp/pi-intercom-<uid>` broker or active installed package copy while running tests.
- Use native Node and Pi SDK APIs when they meet requirements rather than reimplementing them.
- `quality/check.ts` enforces compiler flags, lint/formatter membership, test-dependency isolation, and exact operation-bound lint directives (`quality/directives.ts`; rationale in [docs/quality-exceptions.md](docs/quality-exceptions.md)).
- Keep run replies (`src/agent/view.ts`) separate from saved results and raw projections, and keep keyboard and mouse `/agents` history navigation under `Reading` without syncing a cached client.

## Verification

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) and [current Strict Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md). Pinned standard versions and standing waivers live in [.fitchhub/standards-record.json](.fitchhub/standards-record.json); opt-in `QX-*` directive contracts and repository quality notes live in [docs/quality-exceptions.md](docs/quality-exceptions.md).
- Docs: `npm run format:check` and `npm run check:quality`. `npm run smoke:package` checks packaged files and isolated actors.
- Run narrow checks locally for behavior the change can affect (`npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run check:quality`, `npm run check:size`, `npm run check:waivers`, `npm run check:workflow-pins`, and targeted `scripts/run-tests.mjs` suites). Keep full `npm run ci` in hosted CI, and never edit source or tests while checks run in that checkout.
- Qualify official Pi and `fitchmultz/pi` separately (`npm run test:fork` redirects `@earendil-works/pi-*` and `typebox` to the installed fork build without mutating `node_modules`); matching version numbers do not prove matching runtime behavior.
