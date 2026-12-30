# Quality standard and exceptions

## [Agentic Engineering Baseline v1.8](https://fitchhub.com/standards/agent-baseline/v1.8.md) and [Strict Oxlint and Oxfmt v6.4](https://fitchhub.com/standards/oxlint-oxfmt/v6.4.md)

Use `npm ci` and the [locked tools](../package-lock.json) on Node.js 26.13.1+, which is tested and supported. Node 24 installs are not blocked, but Node 24 has no support guarantee and zero Node 24 CI testing. The [CI workflow](../.github/workflows/pi-compatibility.yml) partitions `npm run ci` into static build and checks, then package, unit, and integration tests on official Pi and Fitch Pi. The compatibility check requires every selected lane.

- **Standards record and standing waivers:** Pinned standard versions, optional finite `sizeOverrides`, and owner-approved standing waivers live in [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) and are enforced by `npm run check:waivers` (`scripts/check-waivers.mjs --probe`). Standing waivers currently cover `skipLibCheck: true` on the root TypeScript project (for transitive `@google/genai` DOM globals) and fleet-coordinated first-party `fitchmultz/.github/...@main` release callers. Per Baseline v1.8 Appendix B, executable configs and CI receipts own resolved tool versions, file inventories, and check counts.
- **Oxlint profile:** [Oxlint](../.oxlintrc.json) retains the Node plugin and viewer host-import boundary, with React and `jsx-a11y` overrides scoped to `roam/`. Production uses the standard limits for modified complexity, depth, parameters, and lines (`15/4/7/1000`); test suites, fixtures, test support, and dedicated `*.test-d.*` / `*.spec-d.*` type tests use `20/5/8/2000` (`max-lines: 2000`). Only test suites allow the package-scoped `node:test` registration safe calls (`nodeTest`, `nodeIt`, `nodeDescribe`). The three standalone `node:assert` smoke scripts (`scripts/compat-host.mjs`, `scripts/package-smoke.mjs`, `scripts/native-package-smoke.mjs`) keep production structural limits while setting `checkTypePredicates: false` so runtime equality assertions still check actual values when static types agree. `npm run check:size` (`scripts/check-size.sh`) enforces the shared raw-byte and physical-line ceilings alongside Oxlint.
- **TypeScript strictness and declarations:** The root [NodeNext project](../tsconfig.json) checks maintained TS and JS with full Baseline/v6.4 strictness, including `noPropertyAccessFromIndexSignature: true`, `allowUnusedLabels: false`, and `allowUnreachableCode: false`. [`tsconfig.build.json`](../tsconfig.build.json) runs type-checked by default for `npm run build`; only install-time [`scripts/prepare.mjs`](../scripts/prepare.mjs) passes `--no-check` so source installs without host peer dependencies can emit `dist`. Lightweight repository-only peer slices in `types/pi-roam-*.d.ts` (`types/pi-roam-peer.d.ts`, `types/pi-roam-web-peer.d.ts`) are checked under `skipLibCheck: false` by `npm run typecheck:declarations` and verified against real Roam hosts in [`scripts/compat-matrix/cell-roam.ts`](../scripts/compat-matrix/cell-roam.ts), alongside the installed consumer checks in [`development.md`](development.md).
- **Formatting:** [Oxfmt](../.oxfmtrc.json) owns supported maintained files. npm owns the lockfile; the [build](../scripts/build.mjs) stages and replaces untracked runtime and declaration outputs. There are no standalone templates.

### Workflow checks

- `npm run check:workflow-pins` ([`scripts/check-workflow-pins.mjs`](../scripts/check-workflow-pins.mjs)) enforces full commit-SHA pinning on external GitHub Actions and checks first-party `fitchmultz/.github` reusable workflow callers. Non-secret check callers use `@main` for fleet updates; secret-bearing or OIDC release callers using `fitchmultz/.github/...@main` are tracked as owner-approved standing waivers in [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json). Called workflows check out their own automation at `job.workflow_sha` unless given the exact automation revision from the resolver or release plan.
- `npm run check:shell` requires ShellCheck and actionlint. [actionlint 1.7.12 issue #657](https://github.com/rhysd/actionlint/issues/657) reports `unexpected key "queue" for "concurrency" section` on [npm version](../.github/workflows/npm-version.yml). The [shell gate](../scripts/check-shell.sh) checks for `concurrency.queue: max` to avoid dropping waiting release reconciliations and ignores that diagnostic only for this file. All other workflows run without the filter. Remove the filter once actionlint recognizes the key.

## Directive policy

[`quality/directives.ts`](../quality/directives.ts) (`npm run check:quality`) and [`test/unit/strict-oxlint-policy.test.ts`](../test/unit/strict-oxlint-policy.test.ts) bind each opt-in `QX-*` `oxlint-disable-next-line` directive to its exact file, rule, enclosing owner, and AST operation (kept outside `.fitchhub/standards-record.json`'s `waivers` array per Oxlint & Oxfmt v6.4 Appendix B). Oxlint rejects unused directives. Range, file, and bulk suppressions are forbidden.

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

- **Expiry:** Remove the cast, directive, and policy entry when the registration disappears or `npm run typecheck` accepts direct `pi.on("working_session_save", ...)` registration against the official SDK.

`test/fixtures/single-agent-provider.mjs` casts bound `pi.on` only to register `working_session_save`, which exists on `fitchmultz/pi` (parking) and is absent from official Pi's `ExtensionAPI` event overloads (`pi.events.on` uses a separate bus).

- **Remaining protection, lost detection, and verification:** Only that bound `pi.on` registration is exempted; all other SDK calls remain type-checked. Safety assumes the fork emits `{ signal, boundary, ... }` matching the fixture's compatibility shape while official Pi never emits `working_session_save` and keeps actors resident. Fork native park/orphan/saved-generation tests and official resident-fallback tests verify both hosts. Revisit when official Pi declares `working_session_save` or the fork changes its contract.

## QX-007 Native SQLite prototype forwarding (`typescript/unbound-method`)

- **Expiry:** Remove the directive and policy entry when the prototype capture disappears or `npm run lint` accepts that capture without the directive.

`test/fixtures/intercom-wake-window.ts` captures `DatabaseSync.prototype.exec` and invokes it exclusively via `nativeExec.call(this, sql)` inside a real instance method to pause exclusive-lock tests after publication without exposing private production `DatabaseSync` handles (`bind(DatabaseSync.prototype)` throws `Illegal invocation`).

- **Remaining protection, lost detection, and verification:** `checkNativeReceiver` in `quality/directives.ts` enforces one `FunctionExpression` replacement and one `nativeExec.call(this, sql)` call with zero escape, while all other unbound methods remain errors; native wake-window integration tests and `test/unit/strict-oxlint-policy.test.ts` verify lock behavior and receiver bounds. Revisit if Node's `DatabaseSync` declarations or fixture interception change.
