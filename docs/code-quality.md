# Code quality

This repository adopts the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).
[Quality exceptions](quality-exceptions.md) records the operations that require different treatment.

## Commands

Use the committed npm lockfile. To check a local checkout, run:

```sh
npm ci --ignore-scripts
npm run lint
npm run format:check
npm run typecheck
npm run typecheck:declarations
npm run check:quality
npm run build
```

`npm run lint:fix` and `npm run format` write changes.
`npm run lint:agent` reports the same lint findings in a compact format.
To inspect the resolved root config or the files Oxlint selects, run `npx oxlint --print-config`
or `npx oxlint --debug=files .`.

`npm run ci` is the hosted acceptance command. It runs lint, formatting, implementation
and declaration checks, coverage and directive checks, package and install smokes, and
unit and integration tests. It reports individual failures and still runs independent gates.
The package smokes build the artifacts before testing them.

CI qualifies official Pi on Linux and Fitch Pi on Linux and macOS. The two hosts use different
dependency graphs. Android has no published `tsrs` backend, so semantic lint runs on a
supported host.

## Source coverage

- `src/**`, `scripts/**`, `quality/**`, and `.github/scripts/**` use the production profile.
  Mixed-use helpers keep that profile.
- `test/**` contains tests, fixtures, and test-only support. The Node runner profile (§6.4)
  allows only `nodeTest`, `nodeIt`, and `nodeDescribe` imports from `node:test` to leave
  registration promises to the runner. Await or return `t.test(...)` calls from running tests.
- `*.test-d.{ts,mts,cts}` are checked consumer contracts. An expected type failure requires
  an explanation and a passing counterpart.
- Handwritten `*.d.{ts,mts,cts}` use the declaration profile. They have no structural size
  limits. `quality/declarations.ts` checks them and their real dependency closure with
  `skipLibCheck: false`. The repository currently has no handwritten declarations.

`quality/check.ts` checks native lint selection, compiler membership, formatter ownership,
and acceptance command scope. Its inventory includes files hidden by Git ignores outside
of generated, dependency, and private runtime trees. The compiler also checks that production
does not depend on test support through imports, re-exports, aliases, or literal dynamic imports.

`tsconfig.json` checks maintained TypeScript and JavaScript with `noCheck: false`, checked
JavaScript, and explicit ES2025 and Node settings. Normal implementation checking uses
`skipLibCheck: true` because third-party declarations can conflict. `tsconfig.build.json`
and `tsconfig.client.json` only emit files already checked by the root project. Packed-consumer
type tests and native package and install smokes check the emitted results.

Oxfmt owns maintained source and supported document formats. It sorts `package.json` keys
and leaves import order intact. npm owns `package-lock.json`, and the build owns `dist/**`
and temporary publication trees. Captured `docs/evidence/*.log` files retain original command
bytes. No committed generated output needs a separate freshness check.

## Stricter local checks

- Production `max-params` stays at **4** under §9.5. The tighter limit catches growing
  internal signatures and passes the current source. Tests use 6. Production complexity
  is 10, nesting depth is 3, and file length is 800 effective lines. Test complexity is 15,
  depth is 4, and file length is unchecked.
- The `node` Oxlint plugin adds Node-specific checks, including `node/no-exports-assign`,
  which catches CommonJS exports that would be lost by reassigning `exports`.
- The lazy viewer's `no-restricted-imports` override blocks value imports from
  `@earendil-works/**`. Runtime values must come from the selected host through
  `src/agent/observe-layout.ts`, so the viewer uses the correct host's classes.
- TypeScript `noUnusedLocals` catches dead bindings. `erasableSyntaxOnly` and
  `verbatimModuleSyntax` check source executed directly by Node.
- The directive inventory binds each exception to its source file, rule, and operation.
  Oxc's parser distinguishes comments from examples in strings. The checker rejects copied,
  duplicated, stale, multi-line, and wrong-operation directives. Native lint rejects unused
  directives independently.

## Adoption record

- Repository: `fitchmultz/pi-subagents`.
- Standard: [v5.8, 2 December 2026](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md).
- Runtime: Node `>=24.22.3 <25 || >=26.13.1`, npm, and the committed lockfile.
- Tools: Oxlint `1.96.0`, `tsrs` `7.1.0-beta.tsrs8`, Oxfmt `0.81.0`, and TypeScript `7.0.2`.
  `tsrs` supplies type-aware lint; TypeScript remains the canonical compiler gate.
- Repository-owned checks are covered by `quality-coverage.test.ts`,
  `strict-oxlint-policy.test.ts`, `quality-acceptance.test.ts`, and
  `lint-node-test-allowance.test.ts`. The [v5.8 upgrade PR](https://github.com/fitchmultz/pi-subagents/pulls?q=is%3Apr+head%3Achore%2Foxlint-oxfmt-v5-8)
  records local verification and the hosted checks for the integrated revision.
