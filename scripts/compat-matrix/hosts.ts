import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../../src/shared/unknown.ts";
import { assertPathUnder, assertRecord, assertSame, readPackageVersion } from "./common.ts";

export function resolvePackageDir(packageName: string, anchorFile: string): string {
  const manifest = findPackageJSON(packageName, pathToFileURL(anchorFile).href);
  assert.ok(manifest !== undefined, `Failed to resolve ${packageName} from anchor ${anchorFile}`);
  return realpathSync(dirname(manifest));
}

function discoverWorkspacePackages(rootDir: string): ReadonlyMap<string, string> {
  const workspaces = new Map<string, string>();
  for (const subdir of ["packages", "apps"]) {
    const parent = join(rootDir, subdir);
    if (!existsSync(parent)) {
      continue;
    }
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const pkgDir = join(parent, entry.name);
      const pkgJsonPath = join(pkgDir, "package.json");
      if (!existsSync(pkgJsonPath)) {
        continue;
      }
      const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (isRecord(parsed) && typeof parsed["name"] === "string") {
        workspaces.set(parsed["name"], realpathSync(pkgDir));
      }
    }
  }
  return workspaces;
}

interface ScopedDependency {
  readonly name: string;
  readonly version: string;
  readonly required: boolean;
}

function readScopedDependencies(packageDir: string): readonly ScopedDependency[] {
  const raw: unknown = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const manifest = assertRecord(raw, `${packageDir}/package.json`);
  const seen = new Map<string, ScopedDependency>();
  const sections: readonly (readonly [string, boolean])[] = [
    ["dependencies", true],
    ["optionalDependencies", false],
    ["peerDependencies", false],
  ];
  for (const [sectionName, required] of sections) {
    const section = manifest[sectionName];
    if (!isRecord(section)) {
      continue;
    }
    for (const [name, version] of Object.entries(section)) {
      if (!name.startsWith("@earendil-works/") || typeof version !== "string") {
        continue;
      }
      const existing = seen.get(name);
      if (existing === undefined || (required && !existing.required)) {
        seen.set(name, { name, version, required });
      }
    }
  }
  return [...seen.values()];
}

export function verifyPackageGraph(
  anchorFile: string,
  expectedAncestor: string,
  packageNames: readonly string[],
  expectedVersion = "1.12.0",
  fitchForkRoot?: string,
): Record<string, string> {
  const fitchWorkspaces =
    fitchForkRoot === undefined ? undefined : discoverWorkspacePackages(fitchForkRoot);
  const resolved: Record<string, string> = {};
  const queue: {
    readonly name: string;
    readonly fromAnchor: string;
    readonly expectedDepVersion: string | undefined;
    readonly required: boolean;
  }[] = packageNames.map((name) => ({
    name,
    fromAnchor: anchorFile,
    expectedDepVersion: expectedVersion,
    required: true,
  }));
  const visitedAnchors = new Set<string>();

  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) {
      break;
    }
    let resolvedDir: string;
    try {
      resolvedDir = resolvePackageDir(next.name, next.fromAnchor);
    } catch (error) {
      if (!next.required) {
        continue;
      }
      throw error;
    }
    const dir = realpathSync(resolvedDir);
    assertPathUnder(dir, expectedAncestor, `${next.name} (from ${next.fromAnchor})`);
    const expectedWorkspaceDir = fitchWorkspaces?.get(next.name);
    if (expectedWorkspaceDir !== undefined) {
      assertSame(
        dir,
        expectedWorkspaceDir,
        `Fitch fork workspace package ${next.name} must resolve to exact workspace ${expectedWorkspaceDir}, got ${dir}`,
      );
    }
    const version = readPackageVersion(dir);
    if (expectedWorkspaceDir !== undefined || next.expectedDepVersion === expectedVersion) {
      assertSame(
        version,
        expectedVersion,
        `${next.name}: expected version ${expectedVersion}, got ${version}`,
      );
    } else if (
      next.expectedDepVersion !== undefined &&
      /^\d+\.\d+\.\d+$/.test(next.expectedDepVersion)
    ) {
      assertSame(
        version,
        next.expectedDepVersion,
        `${next.name}: expected pinned version ${next.expectedDepVersion}, got ${version}`,
      );
    }
    resolved[next.name] = `${version}@${dir}`;
    const pkgAnchor = join(dir, "package.json");
    if (!visitedAnchors.has(pkgAnchor)) {
      visitedAnchors.add(pkgAnchor);
      for (const dep of readScopedDependencies(dir)) {
        queue.push({
          name: dep.name,
          fromAnchor: pkgAnchor,
          expectedDepVersion: dep.version,
          required: dep.required,
        });
      }
    }
  }
  return resolved;
}

const NODE_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(["node", "import", "default"]);

function extractImportTarget(entry: unknown): string | undefined {
  if (entry === null) {
    assert.fail('exports["./durable"] matched a blocked (null) export target');
  }
  if (typeof entry === "string") {
    return entry;
  }
  if (Array.isArray(entry)) {
    for (const item of entry) {
      if (item === null) {
        continue;
      }
      const target = extractImportTarget(item);
      if (target !== undefined) {
        return target;
      }
    }
    return undefined;
  }
  if (!isRecord(entry)) {
    return undefined;
  }
  for (const [condition, value] of Object.entries(entry)) {
    if (!NODE_IMPORT_CONDITIONS.has(condition)) {
      continue;
    }
    if (value === null) {
      assert.fail(`exports["./durable"] condition "${condition}" maps to null (blocked export)`);
    }
    const target = extractImportTarget(value);
    if (target !== undefined) {
      return target;
    }
  }
  return undefined;
}

export function resolveDurableEntryFromTarget(targetRoot: string): string {
  const manifestPath = join(targetRoot, "package.json");
  const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifest = assertRecord(raw, manifestPath);
  const exportsField = manifest["exports"];
  assert.ok(
    isRecord(exportsField),
    `Target ${targetRoot} package.json must declare an exports map with "./durable".`,
  );
  const durableExport = exportsField["./durable"];
  const rel = extractImportTarget(durableExport);
  assert.ok(
    rel !== undefined && rel.startsWith("./"),
    `Target ${targetRoot} package.json#exports["./durable"] must be a valid "./..." export target, got ${JSON.stringify(durableExport)}.`,
  );
  const candidate = resolve(targetRoot, rel);
  assertPathUnder(candidate, targetRoot, 'exports["./durable"]');
  assert.ok(
    existsSync(candidate),
    `Target ${targetRoot} declares exports["./durable"] -> ${rel}, but ${candidate} does not exist. Build the target first.`,
  );
  return realpathSync(candidate);
}

export function resolveRoamPluginDir(targetRoot: string): string {
  const roamDir = join(targetRoot, "roam");
  const pluginJson = join(roamDir, "plugin.json");
  assert.ok(
    existsSync(pluginJson),
    `Target ${targetRoot} is missing roam/plugin.json (Lane 3 Roam plugin not present in this checkout/tarball).`,
  );
  return realpathSync(roamDir);
}
