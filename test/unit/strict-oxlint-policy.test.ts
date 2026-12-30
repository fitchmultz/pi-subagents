import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { checkCompiler, checkConfiguration, readJson } from "../../quality/configuration.ts";
import { checkDirectiveFiles, checkDirectives } from "../../quality/directives.ts";
import { inventory } from "../../quality/inventory.ts";
import { isRecord } from "../../src/shared/unknown.ts";

const root = join(import.meta.dirname, "../..");

nodeTest("source configuration requires reviewed compiler projects and formatter scope", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ps-policy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = [
    ".oxfmtrc.json",
    ".oxlintrc.json",
    "tsconfig.build.json",
    "tsconfig.client.json",
    "tsconfig.json",
  ];
  const formatter = readJson(root, ".oxfmtrc.json");
  writeFileSync(
    join(directory, ".oxfmtrc.json"),
    `// Local formatting settings\n${JSON.stringify({ ...formatter, printWidth: 90 })}`,
  );
  const lint = readJson(root, ".oxlintrc.json");
  const { options } = lint;
  assert.ok(isRecord(options));
  const lintPath = join(directory, ".oxlintrc.json");
  writeFileSync(lintPath, JSON.stringify(lint));
  checkConfiguration(directory, files);
  for (const [flag, value] of Object.entries({
    typeAware: false,
    denyWarnings: false,
    reportUnusedDisableDirectives: "warn",
    respectEslintDisableDirectives: true,
  })) {
    writeFileSync(lintPath, JSON.stringify({ ...lint, options: { ...options, [flag]: value } }));
    assert.throws(() => checkConfiguration(directory, files), new RegExp(`options\\.${flag}`));
  }
  writeFileSync(
    lintPath,
    JSON.stringify({ ...lint, ignorePatterns: ["dist/**", "dist.staging*/**", "src/**"] }),
  );
  assert.throws(() => checkConfiguration(directory, files), /Lint ignores/);
  writeFileSync(lintPath, JSON.stringify(lint));
  assert.throws(
    () => checkConfiguration(directory, [...files, "oxlint-suppressions.json"]),
    /Bulk lint suppressions/,
  );
  assert.throws(
    () => checkConfiguration(directory, [...files, "tools/oxlint.config.ts"]),
    /nested configuration/,
  );
  assert.throws(
    () => checkConfiguration(directory, [...files, "tools/oxfmt.config.ts"]),
    /nested configuration/,
  );
  assert.throws(
    () => checkConfiguration(directory, [...files, "AGENTS.md", "CLAUDE.md"]),
    /Shadowed CLAUDE\.md/,
  );
  checkConfiguration(directory, [...files, "AGENTS.md", "nested/CLAUDE.md"]);
  writeFileSync(
    join(directory, ".oxfmtrc.json"),
    JSON.stringify({ ...formatter, ignorePatterns: ["src/**"] }),
  );
  assert.throws(() => checkConfiguration(directory, files), /Formatter ignores/);
});

nodeTest("the compiler checker rejects individual strict-family downgrades", () => {
  const config = readJson(root, "tsconfig.json");
  const { compilerOptions } = config;
  assert.ok(isRecord(compilerOptions));
  checkCompiler(config);
  assert.throws(
    () => checkCompiler({ compilerOptions: { ...compilerOptions, lib: ["ES2025"] } }),
    /ESNext.Disposable/,
  );
  for (const [flag, value] of Object.entries({
    strict: false,
    noUnusedLocals: false,
    noUnusedParameters: false,
    checkJs: false,
    noUncheckedIndexedAccess: false,
    noPropertyAccessFromIndexSignature: false,
    exactOptionalPropertyTypes: false,
    strictNullChecks: false,
    verbatimModuleSyntax: false,
    erasableSyntaxOnly: false,
    allowUnusedLabels: true,
    allowUnreachableCode: true,
  })) {
    assert.throws(
      () =>
        checkCompiler({
          compilerOptions: { ...compilerOptions, [flag]: value },
        }),
      new RegExp(`Compiler .*${flag}`),
    );
  }
});

nodeTest(
  "only the authorized operation may consume an exception, including unchanged-count substitutions",
  () => {
    const file = "src/agent/host.ts";
    const source = readFileSync(join(root, file), "utf8");
    const files = inventory(root);
    checkDirectiveFiles(files);
    assert.throws(
      () => checkDirectiveFiles(files.filter((name) => name !== file)),
      /stale exception file/,
    );
    checkDirectives(file, source);
    assert.throws(() => checkDirectives("src/copied.ts", source), /unauthorized directive/);
    const directive = source.split("\n").find((line) => line.includes("oxlint-disable-next-line"));
    assert.ok(directive !== undefined);
    assert.throws(
      () => checkDirectives(file, source.replace(directive, `/*\n${directive.trim().slice(3)} */`)),
      /directive must fit on one line/,
    );
    assert.throws(
      () => checkDirectives(file, source.replace(directive, `/* ${directive.trim().slice(3)} */`)),
      /directive must use a line comment/,
    );
    const unrelated = `\n${directive}\nexport const unrelated: HostSDK = await import("unrelated:" + process.pid);\n`;
    assert.throws(
      () => checkDirectives(file, source.replace(directive, "") + unrelated),
      /unauthorized directive/,
    );
    assert.throws(() => checkDirectives(file, source + unrelated), /unauthorized directive/);
    assert.throws(() => checkDirectives(file, source.replace(directive, "")), /stale exception/);
    const operation = "const sdk: SDKByMode[Mode] = await import(specifier);";
    const multiple = source.replace(
      operation,
      "const sdk: SDKByMode[Mode] = await import(specifier), extra: HostSDK = await import(root);",
    );
    assert.throws(() => checkDirectives(file, multiple), /exactly one operation/);
    assert.throws(
      () =>
        checkDirectives(
          file,
          source.replace(operation, `${operation} extra = await import(root);`),
        ),
      /exactly one operation/,
    );
    const duplicate = source.replace(
      directive,
      `  {\n${directive}\n    ${operation}\n    console.log(sdk);\n  }\n${directive}`,
    );
    assert.throws(() => checkDirectives(file, duplicate), /duplicated exception/);
  },
);

nodeTest(
  "directive-looking strings are data, while real broad and compiler suppressions fail",
  () => {
    checkDirectives("src/example.ts", 'export const example = "// oxlint-disable no-debugger";');
    for (const directive of [
      "// oxlint-disable no-debugger",
      "// oxlint-disable-next-line no-debugger no-void -- QX-999: more than one rule",
      "/* eslint-disable no-debugger */",
      "// @ts-ignore",
      "// @TS-IGNORE",
      "// @ts-nocheck",
      "/// @TS-NOCHECK",
      "// @ts-ignore123",
      "/*\n * @ts-ignore */",
      "//// @ts-expect-error: unexpected debugger",
      "// @TS-EXPECT-ERROR: unexpected debugger",
      "// prettier-ignore",
      "// oxlint-disable-next-line no-debugger -- QX-999: unauthorized",
    ]) {
      assert.throws(() => checkDirectives("src/example.ts", directive + "\ndebugger;"));
      assert.throws(() => checkDirectives("scripts/example.mjs", directive + "\ndebugger;"));
    }
  },
);

nodeTest("negative type tests require explained compiler-checked expectations", () => {
  const source =
    '// @ts-expect-error deliberate incompatible primitive assignment\nconst bad: number = "wrong";';
  checkDirectives("test/fixtures/consumer.test-d.ts", source);
  checkDirectives("test/fixtures/consumer.spec-d.mts", source);
  checkDirectives("test/fixtures/consumer.test-d.tsx", source);
  assert.throws(() => checkDirectives("src/consumer.ts", source), /negative type tests/);
  assert.throws(
    () =>
      checkDirectives(
        "test/fixtures/consumer.test-d.ts",
        source.replace("deliberate incompatible primitive assignment", "short"),
      ),
    /explain/,
  );
});

nodeTest("the captured SQLite method retains its real receiver and cannot escape", () => {
  const file = "test/fixtures/intercom-wake-window.ts";
  const source = readFileSync(join(root, file), "utf8");
  checkDirectives(file, source);
  assert.throws(
    () =>
      checkDirectives(
        file,
        source.replace(
          "nativeExec.call(this, sql)",
          "nativeExec.call(DatabaseSync.prototype, sql)",
        ),
      ),
    /actual database receiver/,
  );
  assert.throws(
    () =>
      checkDirectives(
        file,
        source.replace(
          "nativeExec.call(this, sql);",
          "nativeExec.call(this, sql);\n    nativeExec(sql);",
        ),
      ),
    /cannot escape/,
  );
});

nodeTest("the side-effect import decision belongs to the real isolation bootstrap", () => {
  checkDirectives("test/unit/example.test.ts", 'import "../support/isolated-home.ts";');
  checkDirectives("test/support/example.ts", 'import "./isolated-home.ts";');
  assert.throws(
    () => checkDirectives("test/unit/example.test.ts", 'import "./isolated-home.ts";'),
    /actual isolation owner/,
  );
});
