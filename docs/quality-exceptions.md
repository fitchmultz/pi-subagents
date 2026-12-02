# Quality exceptions

These decisions follow Section 2 of the [v5.8 standard](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).
They preserve supported contracts rather than tolerate existing findings.
They are checked with Oxlint `1.96.0` and `tsrs` `7.1.0-beta.tsrs8`.
`quality/directives.ts` binds each site to its file, rule, enclosing owner, and
operation. Its inventory is not a finding-count budget.

There are 21 next-line directives across 10 files and no range or file disables.
Literal examples in tests and documentation are not directives.

Line numbers below identify directive comments. The following line is the
authorized operation. The checker uses operation identity, not these line numbers.

Node test registrations are a [standard runner profile](code-quality.md#source-coverage).
`tsrs` is the standard type-aware backend. Neither needs a local exception.

## QX-003 Shared native event mutation

Rule: `no-param-reassign` with `props:true` and empty ignore lists.

| Directive location                               | Authorized operation                                  | Why a copy is wrong                                            |
| ------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------- |
| `test/fixtures/native-execution-cwd-owner.ts:59` | `before_agent_start`: `event.systemPromptOptions.cwd` | Pi reads the same structured prompt draft after the handler.   |
| `test/fixtures/native-execution-cwd-owner.ts:65` | `tool_call`: `event.input.path`                       | Pi executes the same mutable input after directory resolution. |
| `test/fixtures/native-execution-cwd-owner.ts:78` | execution-cwd bus request: `request.result`           | The bus caller reads the response on the request it sent.      |

The actual compliant copy alternative, `const updated = { ...event.input,
path: resolve(cwd, event.input.path) }`, does not update the object Pi executes.
Returning that copy is not this callback's protocol. An alias would merely hide
the same mutation. These are supported-contract exceptions, not exceptions for
all parameters named `event` or `request`.

Native execution-cwd integration tests exercise the shared objects against the
real host. The policy checker binds each directive to the authorized operation.
All other mutations remain checked.
Revisit when the SDK or directory-owner protocol offers a returned-value API.

## QX-004 Selected-runtime and built-artifact imports

Rule: `typescript/no-unsafe-assignment`. Computed `import(url)` has type `any`.
The receiving declaration uses the authoritative SDK or source module type,
rather than allowing `any` to propagate.

| Directive location                           | Runtime artifact and required identity                     |
| -------------------------------------------- | ---------------------------------------------------------- |
| `src/agent/host.ts:155`                      | SDK from the caller-selected package root.                 |
| `src/agent/observe-layout.ts:18`             | Selected host's TUI root.                                  |
| `src/agent/observe-layout.ts:20`             | That TUI's layout module.                                  |
| `src/agent/observe-layout.ts:22`             | That TUI's dispatch module.                                |
| `.github/scripts/ci-host.mjs:32`             | `common.mjs` from the workflow-pinned automation checkout. |
| `.github/scripts/ci-host.mjs:37`             | `hosts.mjs` from that same automation checkout.            |
| `scripts/package-smoke.mjs:204`              | Installed package's emitted host loader, not source.       |
| `scripts/package-smoke.mjs:214`              | Installed package's emitted broker launcher.               |
| `test/support/native-host.ts:13`             | Pi AI companion resolved from the caller-selected SDK.     |
| `test/fixtures/single-agent-shutdown.mjs:36` | Supplied repository's compiled agent entry.                |
| `test/fixtures/single-agent-parent.mjs:146`  | Supplied repository's compiled agent entry.                |
| `test/fixtures/single-agent-parent.mjs:151`  | Its already-loaded process owner.                          |
| `test/fixtures/single-agent-parent.mjs:156`  | Its already-loaded session-target owner.                   |
| `test/fixtures/single-agent-parent.mjs:161`  | Its already-loaded storage owner.                          |
| `test/fixtures/single-agent-parent.mjs:166`  | Its compiled intercom extension when that phase needs it.  |
| `test/fixtures/single-agent-parent.mjs:601`  | Its compiled broker client constructor.                    |

The simple statically typed alternative is:

```ts
import * as sdk from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
```

That resolves the fixture's development graph and source, not a caller-selected
SDK or installed artifact. It loses the very behavior these owners and tests
promise. Static imports of private emitted JavaScript also pull stripped output
into checked-JS compilation; a measured alternative produced missing annotations
and incompatible generic storage signatures. Adding permissive declarations
would not prove that arbitrary selected artifacts match them.

Several boundaries do disappear through real reuse: three fixture SDK imports use
the existing `loadSDK`, and four companion lookups share `loadNativeAI`, which
owns SDK-relative resolution. Compatible smoke-script imports use literal package
specifiers after `compat-host.mjs` verifies their graph. The remaining sites cannot
use that narrower assumption without dropping caller-selected roots or testing
source instead of production output.

Safety rests on trusted installed/generated code and matched host qualification,
not a property-presence predicate. Such a predicate cannot verify class private
brands, overloads, generics, or return contracts. `packageRoot` validates SDK
package identity; companion resolution starts at that root. Build/package smokes
compare exact SDK identity, verify detached runtime modules validate on
`@earendil-works/pi-schema` without loading `typebox`, and exercise actual
emitted consumers.
The CI automation interfaces match the workflow's immutable automation revision
`1f78bd6585d8a5570f0226cca0b6877c9f4dd9c2`; its actual host qualification exercises
both imported APIs.

Native lint checks the annotated imports, including unused directives.
The policy checker rejects a directive moved to another computed import even
with the total unchanged. All downstream unsafe-call, member, argument, return,
and assertion rules remain active.

Lost detection: these assignments trust that the selected module implements its
declared ABI. Unsupported or substituted code can violate that assumption.
Official/fork compatibility, artifact provenance, class identity, and real
consumer tests remain required. Revisit on module-path, SDK ABI, build-output,
automation-revision, or native computed-import typing changes.

## QX-005 Isolation before module evaluation

Rule: `import/no-unassigned-import`, test-profile allowance in `.oxlintrc.json`,
limited to `../support/isolated-home.ts` and
`./isolated-home.ts`. The parser also resolves the relative request and requires
the actual owner `test/support/isolated-home.ts`, not a same-named file elsewhere.

This module sets private HOME, runtime paths, and child environment before
imported production modules evaluate. Calling an initializer in the test body
runs after static imports and can initialize storage against the real user home.
Importing a token just to appease lint adds a dummy export without changing the
side-effect contract. A dynamic-import rewrite of every consumer would alter
module evaluation solely to avoid an accurately intentional side-effect import.

Other unassigned imports remain errors. Native lint checks the allowed requests;
the policy keeper rejects a wrong-origin same-named bootstrap. The isolated
filesystem/process tests verify runtime behavior. Lost detection is limited to
this owner's intentional initialization. Revisit if isolation moves to a native
runner preloader that also covers direct test execution.

## QX-006 Fork working-session participation

Rule: `typescript/no-unsafe-type-assertion` at
`test/fixtures/single-agent-provider.mjs:165`, only the bound `pi.on` used for
`working_session_save`. This event is implemented by the maintained fork but
absent from official Pi's event overloads.

The fixture derives the event from the selected SDK when declared and otherwise
uses its explicit compatibility shape: signal, boundary, invalidation, and entry
append. The returned value is ignored and typed `void`. The fork's native event
awaits participation; the official host never emits it and keeps actors resident.

Calling `pi.on("working_session_save", handler)` directly cannot compile under
official declarations. Removing the handler drops real save-race/orphan coverage.
Using `pi.events.on` registers on a different bus. A generic `Function` guard or
reflective call would lose the argument/result contract without proving the event.

Native park-command, orphan, and saved-generation tests exercise the fork event.
Official tests exercise the
resident fallback. Lost detection is this one overload bridge, not arbitrary SDK
calls. Revisit when official Pi declares the event or the fork changes its contract.

## QX-007 Native SQLite receiver forwarding

Rule: `typescript/unbound-method` at
`test/fixtures/intercom-wake-window.ts:183`, capturing
`DatabaseSync.prototype.exec` for the publish fixture. Its only call is
`nativeExec.call(this, sql)` inside the replacement native instance method.

The fixture pauses the real exclusive-lock operation after publication. It does
not substitute lock or admission results. Binding the prototype instead is a
real failure:

```ts
const exec = DatabaseSync.prototype.exec.bind(DatabaseSync.prototype);
exec("CREATE TABLE actual(value TEXT)"); // TypeError: Illegal invocation
```

The same operation through `nativeExec.call(db, sql)` creates the real table.
Binding a particular database would require exposing the production owner's
private instance or adding a test-only injection API. A wrapper or reflective
alias would conceal the same capture rather than fix receiver ownership.

The policy checker requires the one real-receiver call and rejects prototype binding, escape, extra
calls, and replacement with an arrow. Native wake-window integration tests own
the actual lock/admission behavior. Lost detection at the capture is replaced by
this bounded receiver check; other unbound methods remain errors.
Revisit if Node's declaration or the fixture's native interception changes.

## Review and verification

Use `npm run lint` and `npm run check:quality` to check the actual directives and
operation inventory. `test/unit/strict-oxlint-policy.test.ts` exercises the
repository's directive rules, including copied and moved directives, the actual
bootstrap import owner, and the SQLite receiver boundary. Review the native
behavior evidence when the operations or their owners change.
