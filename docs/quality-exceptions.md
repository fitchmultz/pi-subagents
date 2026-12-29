# Quality standard and exceptions

## [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) and [Strict Oxlint and Oxfmt v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md)

Use `npm ci` and the [locked tools](../package-lock.json) on Node.js 26.13.1+, which is tested and supported. Node 24 installs are not blocked, but Node 24 has no support guarantee and zero Node 24 CI testing. The [CI workflow](../.github/workflows/pi-compatibility.yml) partitions `npm run ci` into a static build and checks, then package, unit and integration tests on official Pi and Fitch Pi. The compatibility check requires every selected lane.

- [Oxlint](../.oxlintrc.json) retains the Node plugin and viewer host-import boundary. Production uses the standard limits for modified complexity, depth, parameters, and lines (15/4/7/1000). Suites, fixtures, test support, and dedicated type tests use 20/5/8 with no line cap. Only suite patterns get the `node:test` registration aliases. The package smokes and their host assertion helper keep production limits but use the test predicate setting: Node's equality assertions compare actual values even when their static types agree.
- The root [NodeNext project](../tsconfig.json) checks TS and JS. `skipLibCheck` isolates dependency errors (including TS1543 on Pi AI's generated JSON imports). The declaration gate checks handwritten declarations separately without skipping dependencies. The build and client configs only emit; their `noCheck` does not replace the root compiler or the [installed consumer checks](development.md).
- [Oxfmt](../.oxfmtrc.json) owns supported maintained files. npm owns the lockfile; the [build](../scripts/build.mjs) stages and replaces untracked runtime and declaration outputs. There are no standalone templates.

### Adoption evidence

For the 27 December 2026 migration on [c1c78c26](https://github.com/fitchmultz/pi-subagents/commit/c1c78c267946651c48142d67e9ead3184d11d10e), `npm ci --ignore-scripts` resolved Oxlint 1.99.0, Oxfmt 0.84.0, tsrs 7.1.0, and TypeScript 7.1.2 from the unchanged lockfile on macOS arm64, Node 26.15.1, and npm 12.2.3. `npm run check:quality` compared the [maintained source inventory](../quality/inventory.ts) with TypeScript project and program membership and Oxlint's file list. All 403 sources were covered: 225 runtime, 19 scripts, 10 evals, 8 quality tools, 3 hidden CI scripts, 61 unit suites, 29 integration suites, 20 support files, and 28 fixtures.

`npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run typecheck:declarations` (no handwritten declarations), `npm run check:shell`, and `npm run build` passed. With the native backend missing, `tsrs-lint` failed and `npm run lint` exited 1. Focused unit tests passed on official Pi and Fitch Pi, and the official Pi observer integration suite passed. Full host qualification remains a hosted CI gate.

### Workflow checks

- First-party `fitchmultz/.github` workflows use `@main` for fleet updates. The called workflows check out their own automation at `job.workflow_sha` unless given the exact automation revision from the resolver or release plan. The compatibility receipt records that revision. External actions use full commit SHAs.
- `npm run check:shell` requires ShellCheck and actionlint. [actionlint 1.7.12 issue #657](https://github.com/rhysd/actionlint/issues/657) reports `unexpected key "queue" for "concurrency" section` on [npm version](../.github/workflows/npm-version.yml). The [shell gate](../scripts/check-shell.sh) checks for `queue: max` to avoid dropping waiting release reconciliations and ignores that diagnostic only for this file. All other workflows run without the filter. Remove the filter once actionlint recognizes the key.

At [initial adoption](https://github.com/fitchmultz/pi-subagents/commit/4da3513a2db09a2d244ff6eb6b16a1d93a4ad99e), a floating call to the public client from hidden JS failed typed lint without `dist`. So did an unawaited context subtest, an unrelated Promise, a discarded `forEach` return and an unused disable. Removing the four type-test directives exposed only the private import, forbidden spawn, missing guard and missing message ID diagnostics. Removing all lint directives exposed exactly the reviewed operations below.

## Directive policy

[`quality/directives.ts`](../quality/directives.ts) (`npm run check:quality`) and [`test/unit/strict-oxlint-policy.test.ts`](../test/unit/strict-oxlint-policy.test.ts) bind each `oxlint-disable-next-line` directive to its exact file, rule, enclosing owner and AST operation. Oxlint rejects unused directives. Range, file and bulk suppressions are forbidden.

## QX-004 Selected-runtime and built-artifact dynamic imports (`typescript/no-unsafe-assignment`)

- **Expiry:** Remove a site's directive and policy entry when the computed import disappears or `npm run lint` no longer reports `no-unsafe-assignment` there with the directive removed.

Computed `await import(url)` returns `any` in TypeScript. Static specifiers would resolve the checkout's `devDependencies` and TypeScript source instead of the caller-selected Pi host (`src/agent/host.ts`, `src/agent/observe-layout.ts`, `test/support/native-host.ts`), workflow-pinned CI automation (`.github/scripts/ci-host.mjs`), or packed emitted `dist/` modules (`scripts/package-smoke.mjs`, `test/fixtures/single-agent-*.mjs`).

- **Remaining protection:** Each site assigns immediately into the authoritative SDK or module interface while keeping downstream `no-unsafe-call`, `no-unsafe-member-access`, `no-unsafe-argument`, `no-unsafe-return`, and `no-unsafe-type-assertion` rules active, and `quality/directives.ts` rejects moving a directive to any other computed import.
- **Lost detection and unverified safety assumptions:** Assigning to a typed interface does not prove at compile time that the dynamically loaded module implements that ABI (including class private brands, overloads, generics, or return contracts) or guard against substituted code at `url`. Safety assumes trusted installed/emitted artifacts, validated caller-selected Pi host roots, and the exact CI automation revision selected and recorded by the qualification workflow.
- **Compensating verification:** `packageRoot` validates SDK package identity before companion resolution (`src/agent/host.ts`, `test/support/native-host.ts`); [`scripts/package-smoke.mjs`](../scripts/package-smoke.mjs) and [`scripts/check-compat.mjs`](../scripts/check-compat.mjs) (`npm run smoke:package`, `npm run check:compat`) verify exact host/SDK identity, detached runtime validation on `@earendil-works/pi-schema` without loading `typebox`, and real emitted `dist/` consumers; hosted CI qualification exercises `.github/scripts/ci-host.mjs` across official Pi and `fitchmultz/pi`. Revisit on module-path, SDK ABI, build-output, automation-revision, or native computed-import typing changes.

## QX-005 Pre-import home isolation (`import/no-unassigned-import`)

- **Expiry:** Remove each allowlisted specifier from the test override when its last isolation import disappears. Retire the override when direct `node --test` runs isolate homes without side-effect imports of `test/support/isolated-home.ts`.

Tests side-effect import `../support/isolated-home.ts` / `./isolated-home.ts` first so `HOME`, runtime socket directories, and child environment variables are isolated before static production imports evaluate (calling an initializer later can touch the real user home, and dummy exports add noise without changing the side-effect contract).

- **Remaining protection, lost detection, and verification:** Other unassigned imports remain errors; `quality/directives.ts` resolves relative specifiers to require the exact owner `test/support/isolated-home.ts`, and isolated filesystem/process tests plus `test/unit/strict-oxlint-policy.test.ts` verify runtime isolation and wrong-origin rejection. Revisit if a native runner preloader covers direct test execution.

## QX-006 Fork `working_session_save` event registration (`typescript/no-unsafe-type-assertion`)

- **Expiry:** Remove the cast, directive and policy entry when the registration disappears or `npm run typecheck` accepts direct `pi.on("working_session_save", ...)` registration against the official SDK.

`test/fixtures/single-agent-provider.mjs` casts bound `pi.on` only to register `working_session_save`, which exists on `fitchmultz/pi` (parking) and is absent from official Pi's `ExtensionAPI` event overloads (`pi.events.on` uses a separate bus).

- **Remaining protection, lost detection, and verification:** Only that bound `pi.on` registration is exempted; all other SDK calls remain type-checked. Safety assumes the fork emits `{ signal, boundary, ... }` matching the fixture's compatibility shape while official Pi never emits `working_session_save` and keeps actors resident. Fork native park/orphan/saved-generation tests and official resident-fallback tests verify both hosts. Revisit when official Pi declares `working_session_save` or the fork changes its contract.

## QX-007 Native SQLite prototype forwarding (`typescript/unbound-method`)

- **Expiry:** Remove the directive and policy entry when the prototype capture disappears or `npm run lint` accepts that capture without the directive.

`test/fixtures/intercom-wake-window.ts` captures `DatabaseSync.prototype.exec` and invokes it exclusively via `nativeExec.call(this, sql)` inside a real instance method to pause exclusive-lock tests after publication without exposing private production `DatabaseSync` handles (`bind(DatabaseSync.prototype)` throws `Illegal invocation`).

- **Remaining protection, lost detection, and verification:** `checkNativeReceiver` in `quality/directives.ts` enforces one `FunctionExpression` replacement and one `nativeExec.call(this, sql)` call with zero escape, while all other unbound methods remain errors; native wake-window integration tests and `test/unit/strict-oxlint-policy.test.ts` verify lock behavior and receiver bounds. Revisit if Node's `DatabaseSync` declarations or fixture interception change.
