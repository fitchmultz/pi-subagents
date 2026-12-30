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
const oldPiScopePattern = /@mariozechner\/pi-/;
const piPackageJsonSubpathPattern = /@earendil-works\/pi-[^"']+\/package\.json/;
const cjsPiPackageResolutionPattern = /require(?:\.resolve)?\(\s*["']@earendil-works\/pi-/;

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(entryPath));
    } else if (entry.name.endsWith(".ts")) {
      files.push(entryPath);
    }
  }
  return files;
}

function readPackageJson(): Readonly<Record<string, unknown>> {
  return parseJsonObject(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
}

function rootPackageName(specifier: string): string {
  return specifier.split("/").slice(0, 2).join("/");
}

nodeTest("direct @earendil-works runtime imports are declared for local installs", () => {
  const packageJson = readPackageJson();
  const dependencies = objectValue(packageJson["dependencies"] ?? {});
  const devDependencies = objectValue(packageJson["devDependencies"] ?? {});
  const declared = new Set([...Object.keys(dependencies), ...Object.keys(devDependencies)]);
  const imported = new Set<string>();

  for (const file of [
    ...collectTsFiles(path.join(projectRoot, "src")),
    ...collectTsFiles(path.join(projectRoot, "test")),
  ]) {
    const source = fs.readFileSync(file, "utf-8");
    for (const match of source.matchAll(sourceImportPattern)) {
      const captures: readonly (string | undefined)[] = match;
      const specifier = captures[1] ?? captures[2];
      assert.ok(specifier !== undefined, `Missing import specifier in ${file}`);
      imported.add(rootPackageName(specifier));
    }
  }

  const missing = [...imported].filter((specifier) => !declared.has(specifier)).sort();
  assert.deepEqual(missing, []);
});

nodeTest("Pi development dependencies use one exact baseline with optional wildcard peers", () => {
  const packageJson = readPackageJson();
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

nodeTest("old pi package scope is not used by source or tests", () => {
  for (const file of [
    ...collectTsFiles(path.join(projectRoot, "src")),
    ...collectTsFiles(path.join(projectRoot, "test")),
  ]) {
    const source = fs.readFileSync(file, "utf-8");
    assert.equal(oldPiScopePattern.test(source), false, file);
  }
});

nodeTest("Pi package resolution stays export-map safe", () => {
  for (const file of [
    ...collectTsFiles(path.join(projectRoot, "src")),
    ...collectTsFiles(path.join(projectRoot, "test")),
  ]) {
    const source = fs.readFileSync(file, "utf-8");
    assert.equal(
      piPackageJsonSubpathPattern.test(source),
      false,
      `${file} should not resolve unexported package.json subpaths`,
    );
    assert.equal(
      cjsPiPackageResolutionPattern.test(source),
      false,
      `${file} should not use CommonJS resolution for ESM-only Pi packages`,
    );
  }
});
