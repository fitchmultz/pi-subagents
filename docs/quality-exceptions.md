# Quality exceptions

`quality/directives.ts` binds every `oxlint-disable-next-line` directive to its exact file, rule, enclosing owner, and AST operation (`npm run check:quality`); no range or file disables are permitted. This note records only why each exception preserves a real runtime contract rather than using a naive workaround.

## QX-003 Shared native event mutation (`no-param-reassign`)

`test/fixtures/native-execution-cwd-owner.ts` mutates `event.systemPromptOptions.cwd` (`before_agent_start`), `event.input.path` (`tool_call`), and `request.result` (execution-cwd bus) in place because Pi and the event-bus caller read those exact mutated objects rather than a returned shallow copy.

## QX-004 Selected-runtime and built-artifact dynamic imports (`typescript/no-unsafe-assignment`)

Computed `await import(url)` returns `any` in TypeScript. Static specifiers would resolve the checkout's `devDependencies` and TypeScript source instead of the caller-selected Pi host (`src/agent/host.ts`, `src/agent/observe-layout.ts`, `test/support/native-host.ts`), workflow-pinned CI automation (`.github/scripts/ci-host.mjs`), or packed emitted `dist/` modules (`scripts/package-smoke.mjs`, `test/fixtures/single-agent-*.mjs`). Each site assigns directly into the authoritative module interface while keeping downstream `no-unsafe-*` rules active.

## QX-005 Pre-import home isolation (`import/no-unassigned-import`)

Tests side-effect import `../support/isolated-home.ts` / `./isolated-home.ts` first so `HOME`, runtime socket directories, and child environment variables are isolated before static production imports evaluate. `quality/directives.ts` verifies the resolved target is `test/support/isolated-home.ts`.

## QX-006 Fork `working_session_save` event registration (`typescript/no-unsafe-type-assertion`)

`test/fixtures/single-agent-provider.mjs` casts bound `pi.on` only to register `working_session_save`, which exists on `fitchmultz/pi` (parking) and is absent from official Pi's `ExtensionAPI` event overloads.

## QX-007 Native SQLite prototype forwarding (`typescript/unbound-method`)

`test/fixtures/intercom-wake-window.ts` captures `DatabaseSync.prototype.exec` and invokes it exclusively via `nativeExec.call(this, sql)` inside a real instance method to pause exclusive-lock tests after publication without exposing private production `DatabaseSync` handles (`bind(DatabaseSync.prototype)` throws `Illegal invocation`).
