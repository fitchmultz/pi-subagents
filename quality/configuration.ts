import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";
import { run } from "./process.ts";

export function readJson(root: string, file: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(readFileSync(join(root, file), "utf8"), errors, {
    allowTrailingComma: true,
  });
  const [first] = errors;
  if (first !== undefined) {
    throw new Error(`${file}:${first.offset}: ${printParseErrorCode(first.error)}`);
  }
  assert.ok(isRecord(value), `${file} must contain an object`);
  return value;
}

export function checkCompiler(config: Record<string, unknown>): void {
  assert.ok(isRecord(config["compilerOptions"]));
  const options = config["compilerOptions"];
  assert.ok(
    Array.isArray(options["lib"]) &&
      options["lib"].some(
        (lib: unknown) => typeof lib === "string" && lib.toLowerCase() === "esnext.disposable",
      ),
    "Compiler requires ESNext.Disposable",
  );
  for (const flag of [
    "strict",
    "noUnusedLocals",
    "noUnusedParameters",
    "noImplicitReturns",
    "noFallthroughCasesInSwitch",
    "noImplicitOverride",
    "noUncheckedIndexedAccess",
    "noPropertyAccessFromIndexSignature",
    "exactOptionalPropertyTypes",
    "noUncheckedSideEffectImports",
    "forceConsistentCasingInFileNames",
    "verbatimModuleSyntax",
    "erasableSyntaxOnly",
    "allowJs",
    "checkJs",
  ]) {
    assert.equal(options[flag], true, `Compiler requires ${flag}`);
  }
  for (const flag of ["noCheck", "allowUnusedLabels", "allowUnreachableCode"]) {
    assert.equal(options[flag], false, `Compiler requires ${flag} = false`);
  }
  for (const flag of [
    "alwaysStrict",
    "noImplicitAny",
    "noImplicitThis",
    "strictNullChecks",
    "strictFunctionTypes",
    "strictBindCallApply",
    "strictPropertyInitialization",
    "strictBuiltinIteratorReturn",
    "useUnknownInCatchVariables",
  ]) {
    assert.notEqual(options[flag], false, `Compiler cannot disable ${flag}`);
  }
}

export function compilerConfig(root: string, project = "tsconfig.json"): Record<string, unknown> {
  const value: unknown = JSON.parse(
    run(process.execPath, ["scripts/typescript.mjs", "--showConfig", "--project", project], root),
  );
  assert.ok(isRecord(value), `TypeScript must resolve ${project}`);
  return value;
}

export function checkEmitConfigs(root: string): void {
  const declarationEntries = ["src/durable/index.ts", "src/intercom-client.ts"];
  for (const [project, required] of [
    ["tsconfig.build.json", ["src/index.ts", ...declarationEntries]],
    ["tsconfig.client.json", declarationEntries],
    [
      "tsconfig.roam.json",
      ["roam/web.tsx", "types/pi-roam-peer.d.ts", "types/pi-roam-web-peer.d.ts"],
    ],
  ] as const) {
    const { compilerOptions, files } = compilerConfig(root, project);
    assert.ok(isRecord(compilerOptions), `${project} must report compiler options`);
    assert.equal(compilerOptions["noCheck"], false, `${project} requires noCheck = false`);
    if (project !== "tsconfig.build.json") {
      assert.equal(
        compilerOptions["skipLibCheck"],
        false,
        `${project} requires skipLibCheck = false`,
      );
    }
    assert.ok(isUnknownArray(files), `${project} must report file membership`);
    const entries = new Set(
      files.map((file) => {
        assert.ok(typeof file === "string");
        return resolve(root, file);
      }),
    );
    for (const entry of required) {
      assert.ok(entries.has(resolve(root, entry)), `${project}: missing entrypoint ${entry}`);
    }
  }
}

export function checkConfiguration(root: string, files: readonly string[]): void {
  assert.ok(!files.includes("oxlint-suppressions.json"), "Bulk lint suppressions are forbidden");
  const { ignorePatterns } = readJson(root, ".oxfmtrc.json");
  const otherOwners = new Set(["package-lock.json", "dist/**", "dist.staging*/**"]);
  assert.ok(
    ignorePatterns === undefined ||
      (Array.isArray(ignorePatterns) &&
        ignorePatterns.every(
          (pattern: unknown) => typeof pattern === "string" && otherOwners.has(pattern),
        )),
    "Formatter ignores may only select npm or build output",
  );
  const compositions = files.filter(
    (file) =>
      /(?:^|\/)(?:\.oxlint|\.oxfmt|ox(?:lint|fmt)\.config|tsconfig).*\.(?:jsonc?|[cm]?[jt]s)$/.test(
        file,
      ) || /(?:^|\/)\.(?:eslint|oxfmt|prettier)ignore$/.test(file),
  );
  assert.ok(
    isDeepStrictEqual(compositions, [
      ".oxfmtrc.json",
      ".oxlintrc.json",
      "tsconfig.build.json",
      "tsconfig.client.json",
      "tsconfig.json",
      "tsconfig.roam.json",
    ]),
    `Review nested configuration and compiler coverage explicitly: ${compositions.join(", ")}`,
  );
  if (files.includes(".oxlintrc.json")) {
    const { options, ignorePatterns: lintIgnores } = readJson(root, ".oxlintrc.json");
    assert.deepEqual(
      lintIgnores,
      ["dist/**", "dist.staging*/**"],
      "Lint ignores must match the build output allowlist",
    );
    assert.ok(isRecord(options), ".oxlintrc.json must contain options");
    for (const [flag, value] of Object.entries({
      typeAware: true,
      denyWarnings: true,
      reportUnusedDisableDirectives: "error",
      respectEslintDisableDirectives: false,
    })) {
      assert.equal(options[flag], value, `.oxlintrc.json requires options.${flag} = ${value}`);
    }
  }
  const fileSet = new Set(files);
  const shadowedClaude = files.filter((file) => {
    if (!(file === "CLAUDE.md" || file.endsWith("/CLAUDE.md"))) {
      return false;
    }
    const prefix = file.slice(0, -"CLAUDE.md".length);
    return fileSet.has(`${prefix}AGENTS.md`);
  });
  assert.deepEqual(shadowedClaude, [], "Shadowed CLAUDE.md alongside AGENTS.md");
}
