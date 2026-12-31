import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { checkMembership, checkDependencies, inventory } from "../../quality/inventory.ts";
import { checkEmitConfigs, compilerConfig, readJson } from "../../quality/configuration.ts";
import { isRecord } from "../../src/shared/unknown.ts";

const repository = join(import.meta.dirname, "../..");

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "ps-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  const copied = [
    ".gitignore",
    ".oxlintrc.json",
    ".oxfmtrc.json",
    "tsconfig.json",
    "package.json",
    "scripts/typescript.mjs",
    "quality/declarations.ts",
    "quality/inventory.ts",
    "quality/process.ts",
    "quality/compiler.ts",
    "src/shared/unknown.ts",
  ];
  for (const file of copied) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), readFileSync(join(repository, file)));
  }
  const git = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(join(root, "src/covered.ts"), "export const covered = 1;\n");
  writeFileSync(join(root, "src/hidden.ts"), "export const hidden = 2;\n");
  writeFileSync(
    join(root, "src/checked.mjs"),
    "/** @type {number} */\nexport const checked = 1;\n",
  );
  return root;
}

function npm(root: string, script: string): ReturnType<typeof spawnSync> {
  const env = { ...process.env };
  // This is an independent CLI invocation, not a worker in the enclosing Node test run.
  delete env["NODE_TEST_CONTEXT"];
  delete env["NODE_TEST_WORKER_ID"];
  return spawnSync("npm", ["run", script], { cwd: root, encoding: "utf8", env });
}

nodeTest("native compiler and lint membership reject omitted maintained files", (t) => {
  const root = project(t);
  const files = inventory(root);
  checkMembership(root, files, compilerConfig(root));
  const compiler = readJson(root, "tsconfig.json");
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      ...compiler,
      exclude: ["node_modules", "dist", "dist.staging*", "src/hidden.ts"],
    }),
  );
  assert.throws(
    () => checkMembership(root, files, compilerConfig(root)),
    /src\/hidden.ts: missing compiler coverage/,
  );
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify(compiler));

  const lint = readJson(root, ".oxlintrc.json");
  writeFileSync(
    join(root, ".oxlintrc.json"),
    JSON.stringify({
      ...lint,
      ignorePatterns: ["dist/**", "dist.staging*/**", "src/hidden.ts"],
    }),
  );
  assert.throws(
    () => checkMembership(root, files, compilerConfig(root)),
    /src\/hidden.ts: missing native lint coverage/,
  );
  writeFileSync(join(root, ".oxlintrc.json"), JSON.stringify(lint));

  writeFileSync(join(root, ".gitignore"), "node_modules\nsrc/hidden.ts\n");
  assert.ok(
    inventory(root).includes("src/hidden.ts"),
    "Git-ignored maintained source remains inventoried",
  );
  assert.throws(
    () => checkMembership(root, inventory(root), compilerConfig(root)),
    /coverage|formatting/,
  );
  mkdirSync(join(root, "tools"));
  writeFileSync(join(root, "tools/hidden.mjs"), "export const hidden = 1;\n");
  writeFileSync(join(root, ".gitignore"), "node_modules\ntools/\n");
  assert.ok(
    inventory(root).includes("tools/hidden.mjs"),
    "New maintained roots cannot disappear through an ignore",
  );
  assert.throws(
    () => checkMembership(root, inventory(root), compilerConfig(root)),
    /coverage|formatting/,
  );
});

nodeTest("emit projects must typecheck and include the published entrypoints", (t) => {
  const root = project(t);
  for (const entry of [
    "src/index.ts",
    "src/durable/index.ts",
    "src/intercom-client.ts",
    "roam/web.tsx",
    "types/pi-roam-peer.d.ts",
    "types/pi-roam-web-peer.d.ts",
  ]) {
    mkdirSync(dirname(join(root, entry)), { recursive: true });
    writeFileSync(join(root, entry), "export {};\n");
  }
  const build = readJson(repository, "tsconfig.build.json");
  const client = readJson(repository, "tsconfig.client.json");
  const roam = readJson(repository, "tsconfig.roam.json");
  const buildPath = join(root, "tsconfig.build.json");
  const clientPath = join(root, "tsconfig.client.json");
  const roamPath = join(root, "tsconfig.roam.json");
  writeFileSync(buildPath, JSON.stringify(build));
  writeFileSync(clientPath, JSON.stringify(client));
  writeFileSync(roamPath, JSON.stringify(roam));
  checkEmitConfigs(root);

  for (const [path, config] of [
    [buildPath, build],
    [clientPath, client],
    [roamPath, roam],
  ] as const) {
    const { compilerOptions } = config;
    assert.ok(isRecord(compilerOptions));
    writeFileSync(
      path,
      JSON.stringify({ ...config, compilerOptions: { ...compilerOptions, noCheck: true } }),
    );
    assert.throws(() => checkEmitConfigs(root), /requires noCheck = false/);
    writeFileSync(path, JSON.stringify(config));
  }

  writeFileSync(buildPath, JSON.stringify({ ...build, exclude: ["src/durable"] }));
  assert.throws(
    () => checkEmitConfigs(root),
    /tsconfig\.build\.json: missing entrypoint src\/durable\/index\.ts/,
  );
  writeFileSync(buildPath, JSON.stringify(build));

  writeFileSync(roamPath, JSON.stringify({ ...roam, include: ["roam/web.tsx"] }));
  assert.throws(
    () => checkEmitConfigs(root),
    /tsconfig\.roam\.json: missing entrypoint types\/pi-roam-peer\.d\.ts/,
  );
  writeFileSync(roamPath, JSON.stringify(roam));

  writeFileSync(clientPath, JSON.stringify({ ...client, include: ["src/durable/index.ts"] }));
  assert.throws(
    () => checkEmitConfigs(root),
    /tsconfig\.client\.json: missing entrypoint src\/intercom-client\.ts/,
  );
});

nodeTest(
  "native dependency resolution catches test support through imports, exports, aliases and dynamic imports",
  (t) => {
    const root = project(t);
    mkdirSync(join(root, "test/support"), { recursive: true });
    writeFileSync(join(root, "test/support/helper.ts"), "export const value = 1;\n");
    const file = join(root, "src/covered.ts");
    const config = readJson(root, "tsconfig.json");
    assert.ok(typeof config["compilerOptions"] === "object" && config["compilerOptions"] !== null);
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        ...config,
        compilerOptions: {
          ...config["compilerOptions"],
          paths: { "@fixture": ["./test/support/helper.ts"] },
        },
      }),
    );
    checkDependencies(root, inventory(root));
    for (const source of [
      'import { value } from "../test/support/helper.ts"; export { value };',
      'export { value } from "../test/support/helper.ts";',
      'export const value = await import("../test/support/helper.ts");',
      'export { value } from "@fixture";',
    ]) {
      writeFileSync(file, source);
      assert.throws(
        () => checkDependencies(root, inventory(root)),
        /test\/support\/helper.ts: production depends/,
      );
    }
  },
);

nodeTest("the declaration gate checks handwritten declarations with skipLibCheck disabled", (t) => {
  const root = project(t);
  mkdirSync(join(root, "types"));
  const declaration = join(root, "types/contract.d.ts");
  writeFileSync(declaration, "export declare const value: string;\n");
  let run = npm(root, "typecheck:declarations");
  assert.equal(run.status, 0, String(run.stdout) + String(run.stderr));

  writeFileSync(declaration, "export declare const value: MissingContract;\n");
  run = npm(root, "typecheck:declarations");
  assert.notEqual(run.status, 0);
  assert.match(String(run.stderr), /contract\.d\.ts\(1,\d+\): error TS2304/);
});

nodeTest("the unit command starts long files first and reports failed assertions", (t) => {
  const root = project(t);
  for (const file of [
    "scripts/run-tests.mjs",
    "scripts/run-tests-supervisor.mjs",
    "scripts/run-suite.mjs",
    "scripts/fork-host.mjs",
    "src/shared/post-exit-stdio-guard.ts",
    "src/shared/linux-process.ts",
  ]) {
    writeFileSync(join(root, file), readFileSync(join(repository, file)));
  }
  mkdirSync(join(root, "test/unit"), { recursive: true });
  const file = join(root, "test/unit/fixture.test.ts");
  const source =
    'import assert from "node:assert/strict";\nimport { test as nodeTest } from "node:test";\nnodeTest("assertion control", () => { assert.equal(1, 1); });\n';
  writeFileSync(file, source);
  writeFileSync(
    join(root, "test/unit/pi-intercom-runtime.test.ts"),
    'import { test } from "node:test";\ntest(`long file on worker ${process.env.NODE_TEST_WORKER_ID}`, () => {});\n',
  );
  let run = npm(root, "test:unit");
  assert.equal(run.status, 0, String(run.stdout) + String(run.stderr));
  assert.match(String(run.stdout), /long file on worker 1\b[\s\S]*assertion control/);
  assert.doesNotMatch(String(run.stderr), /skipping running files/);
  writeFileSync(file, source.replace("assert.equal(1, 1)", "assert.equal(1, 2)"));
  run = npm(root, "test:unit");
  assert.notEqual(run.status, 0, String(run.stdout) + String(run.stderr));
  assert.match(String(run.stdout) + String(run.stderr), /ERR_ASSERTION/);
  assert.match(String(run.stdout) + String(run.stderr), /fixture\.test\.ts:3/);
});
