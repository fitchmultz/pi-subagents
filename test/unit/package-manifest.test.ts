import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import { record as objectValue, json as parseJsonObject } from "../support/assertions.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const sourceImportPattern =
  /from\s+["'](@earendil-works\/[^"']+)["']|import\s+["'](@earendil-works\/[^"']+)["']/g;
const piPackageJsonSubpathPattern = /@earendil-works\/pi-[^"']+\/package\.json/;
const cjsPiPackageResolutionPattern = /require(?:\.resolve)?\(\s*["']@earendil-works\/pi-/;

const packageJson = parseJsonObject(
  fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"),
);

nodeTest("Pi imports resolve through declared packages and exported ESM entrypoints", () => {
  const dependencies = objectValue(packageJson["dependencies"] ?? {});
  const devDependencies = objectValue(packageJson["devDependencies"] ?? {});
  const declared = new Set([...Object.keys(dependencies), ...Object.keys(devDependencies)]);

  for (const pattern of ["src/**/*.ts", "test/**/*.ts"]) {
    for (const file of fs.globSync(pattern, { cwd: projectRoot })) {
      const source = fs.readFileSync(path.join(projectRoot, file), "utf8");
      assert.doesNotMatch(source, piPackageJsonSubpathPattern, `${file}: unexported package.json`);
      assert.doesNotMatch(source, cjsPiPackageResolutionPattern, `${file}: CommonJS Pi resolution`);
      for (const [, from, sideEffect] of source.matchAll(sourceImportPattern)) {
        const specifier = from ?? sideEffect;
        assert.ok(specifier !== undefined);
        const name = specifier.split("/").slice(0, 2).join("/");
        assert.ok(declared.has(name), `${file}: undeclared dependency ${name}`);
      }
    }
  }
});

nodeTest("Pi development dependencies use one exact baseline with optional wildcard peers", () => {
  const devDependencies = objectValue(packageJson["devDependencies"]);
  const peerDependencies = objectValue(packageJson["peerDependencies"]);
  const peerDependenciesMeta = objectValue(packageJson["peerDependenciesMeta"]);
  for (const name of [
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-tui",
  ]) {
    const version = devDependencies[name];
    assert.ok(typeof version === "string", name);
    assert.match(version, /^\d+\.\d+\.\d+$/, name);
    assert.equal(devDependencies[name], devDependencies["@earendil-works/pi-coding-agent"], name);
    assert.equal(peerDependencies[name], "*", name);
    assert.equal(objectValue(peerDependenciesMeta[name])["optional"], true, name);
  }
});

nodeTest("package lock uses the public npm registry", () => {
  const lockfile = parseJsonObject(
    fs.readFileSync(path.join(projectRoot, "package-lock.json"), "utf-8"),
  );
  for (const [name, entry] of Object.entries(objectValue(lockfile["packages"] ?? {}))) {
    const resolvedUrl = objectValue(entry)["resolved"];
    if (typeof resolvedUrl !== "string") {
      continue;
    }
    const resolved = new URL(resolvedUrl);
    assert.equal(resolved.protocol, "https:", name);
    assert.equal(resolved.hostname, "registry.npmjs.org", name);
  }
});
