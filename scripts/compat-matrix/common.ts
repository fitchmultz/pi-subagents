import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { addAbortListener, once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { trySignalChildTree } from "../../src/shared/post-exit-stdio-guard.ts";
import { errorMessage, isRecord, isUnknownArray } from "../../src/shared/unknown.ts";
import { resolveFork, sanitizedEnv, tempRootParent } from "../fork-host.mjs";

export type CellId = 1 | 2 | 3 | 4 | 5 | 6;

export const ALL_CELLS: readonly CellId[] = [1, 2, 3, 4, 5, 6];

export const DEFAULT_HOSTS_DIR = "/Volumes/Scratch/pi-subagents-6cell-hosts";

export interface PreparedTarget {
  readonly packageRoot: string;
  readonly packed: boolean;
  readonly version: string;
  readonly cleanupDir: string | undefined;
}

export interface OfficialBaseHost {
  readonly baseRoot: string;
}

export interface FitchBaseHost {
  readonly baseRoot: string;
  readonly commit: string | null;
}

export interface DurableHostPaths {
  readonly durableRoot: string;
  readonly expectedAncestor: string;
}

export interface RoamHostPaths {
  readonly roamRoot: string;
  readonly roamCli: string;
  readonly expectedAncestor: string;
}

export interface CellCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly detail?: string | undefined;
}

export interface CellReport {
  readonly cell: CellId;
  readonly label: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly graph: Readonly<Record<string, string>>;
  readonly checks: readonly CellCheckResult[];
  readonly error?: string | undefined;
}

export type DynamicFn = (...args: readonly unknown[]) => unknown;
export type DynamicCtor = new (...args: readonly unknown[]) => unknown;

export function isCallable(value: unknown): value is DynamicFn {
  return typeof value === "function";
}

export function isConstructor(value: unknown): value is DynamicCtor {
  return typeof value === "function";
}

export function assertRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isRecord(value), `${label}: expected object, got ${typeof value}`);
  return value;
}

export function assertString(value: unknown, label: string): string {
  assert.ok(typeof value === "string", `${label}: expected string, got ${typeof value}`);
  return value;
}

export function assertNumber(value: unknown, label: string): number {
  assert.ok(typeof value === "number", `${label}: expected number, got ${typeof value}`);
  return value;
}

export function assertArray(value: unknown, label: string): readonly unknown[] {
  assert.ok(isUnknownArray(value), `${label}: expected array`);
  return value;
}

export function assertFunction(value: unknown, label: string): DynamicFn {
  assert.ok(isCallable(value), `${label}: expected function, got ${typeof value}`);
  return value;
}

export function assertConstructor(value: unknown, label: string): DynamicCtor {
  assert.ok(isConstructor(value), `${label}: expected constructor, got ${typeof value}`);
  return value;
}

export function getProp(obj: unknown, key: string): unknown {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
    return undefined;
  }
  return Reflect.get(obj, key);
}

export function callMethod(obj: unknown, method: string, ...args: readonly unknown[]): unknown {
  const fn = assertFunction(getProp(obj, method), method);
  return Reflect.apply(fn, obj, args);
}

export async function callAsyncMethod(
  obj: unknown,
  method: string,
  ...args: readonly unknown[]
): Promise<unknown> {
  return await Promise.resolve(callMethod(obj, method, ...args));
}

export async function importDynamicModule(filePath: string): Promise<Record<string, unknown>> {
  const real = realpathSync(filePath);
  const loaded: unknown = await import(pathToFileURL(real).href);
  return assertRecord(loaded, `module ${real}`);
}

export function createShortTempDir(prefix: string): string {
  return mkdtempSync(join(tempRootParent(), prefix));
}

export function removeTempDir(dir: string | undefined): void {
  if (dir === undefined || !existsSync(dir)) {
    return;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

export function removeRuntimeTempDir(dir: string | undefined): void {
  removeTempDir(dir);
  if (dir !== undefined) {
    removeTempDir(`${dir}-agents`);
  }
}

export function isPathUnder(candidate: string, ancestor: string): boolean {
  const realCandidate = realpathSync(candidate);
  const realAncestor = realpathSync(ancestor);
  const rel = relative(realAncestor, realCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function assertPathUnder(candidate: string, ancestor: string, label: string): string {
  const realCandidate = realpathSync(candidate);
  const realAncestor = realpathSync(ancestor);
  assert.ok(
    isPathUnder(realCandidate, realAncestor),
    `${label}: expected ${realCandidate} to resolve inside ${realAncestor}`,
  );
  return realCandidate;
}

export function resolvePackageDir(packageName: string, anchorFile: string): string {
  const manifest = findPackageJSON(packageName, pathToFileURL(anchorFile).href);
  assert.ok(manifest !== undefined, `Failed to resolve ${packageName} from anchor ${anchorFile}`);
  return realpathSync(dirname(manifest));
}

export function readPackageVersion(packageDir: string): string {
  const raw = readFileSync(join(packageDir, "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  const manifest = assertRecord(parsed, `${packageDir}/package.json`);
  return assertString(manifest.version, `${packageDir}/package.json version`);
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
      if (isRecord(parsed) && typeof parsed.name === "string") {
        workspaces.set(parsed.name, realpathSync(pkgDir));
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

export function assertSame(actual: unknown, expected: unknown, message?: string): void {
  if (!Object.is(actual, expected)) {
    assert.fail(message ?? `Expected ${String(actual)} to strictly equal ${String(expected)}`);
  }
}

export function assertDeepSame(actual: unknown, expected: unknown, message?: string): void {
  if (!isDeepStrictEqual(actual, expected)) {
    assert.fail(
      message ?? `Expected ${JSON.stringify(actual)} to deep-equal ${JSON.stringify(expected)}`,
    );
  }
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

export async function pollUntil(
  check: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 30_000,
  intervalMs = 25,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await check()) {
      return;
    }
    await delay(intervalMs, undefined, signal === undefined ? undefined : { signal });
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

export function runCommandSync(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

const activeNodeChildren = new Map<ChildProcess, (force?: boolean) => void>();

function terminateActiveNodeChildren(force = false): void {
  for (const terminate of activeNodeChildren.values()) {
    terminate(force);
  }
}

export interface SupervisorSignalGuard {
  readonly signal: () => NodeJS.Signals | undefined;
  readonly dispose: () => void;
  readonly exitIfSignaled: () => boolean;
}

export function installSupervisorSignalHandlers(): SupervisorSignalGuard {
  let received: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    const force = received !== undefined;
    received ??= signal;
    terminateActiveNodeChildren(force);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  const dispose = (): void => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  };
  return {
    signal: () => received,
    dispose,
    exitIfSignaled: () => {
      if (received === undefined) {
        return false;
      }
      dispose();
      if (process.platform === "win32") {
        process.exit(received === "SIGINT" ? 130 : 143);
      }
      process.kill(process.pid, received);
      return true;
    },
  };
}

export async function runNodeChild(
  args: readonly string[],
  options: {
    readonly command?: string | undefined;
    readonly shell?: boolean | undefined;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs?: number | undefined;
    readonly killGraceMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly inheritStderr?: boolean | undefined;
  },
): Promise<{
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}> {
  options.signal?.throwIfAborted();
  const child = spawn(options.command ?? process.execPath, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", options.inheritStderr === true ? "inherit" : "pipe"],
    shell: options.shell ?? false,
    detached: process.platform !== "win32",
  });
  let stdout = "";
  let stderr = "";
  if (child.stdout !== null) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
  }
  if (child.stderr !== null) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
  }
  const signalChildTree = (signal: NodeJS.Signals): void => {
    if (process.platform === "win32" && child.pid !== undefined && child.pid !== 0) {
      try {
        const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
        if (result.error === undefined && result.status === 0) {
          return;
        }
      } catch {
        // Fall through to child.kill when taskkill cannot run.
      }
    }
    trySignalChildTree(child, signal);
  };
  const timeoutMs = options.timeoutMs ?? 180_000;
  const state = { timedOut: false, terminated: false };
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = (force = false): void => {
    if (force) {
      state.terminated = true;
      clearTimeout(killTimer);
      killTimer = undefined;
      signalChildTree("SIGKILL");
      return;
    }
    if (state.terminated) {
      return;
    }
    state.terminated = true;
    signalChildTree("SIGTERM");
    killTimer = setTimeout(() => {
      signalChildTree("SIGKILL");
    }, options.killGraceMs ?? 3000);
  };
  const onExit = (): void => {
    if (state.terminated) {
      signalChildTree("SIGKILL");
    }
  };
  child.once("exit", onExit);
  activeNodeChildren.set(child, terminate);
  const timer = setTimeout(() => {
    state.timedOut = true;
    terminate();
  }, timeoutMs);
  using _abortListener =
    options.signal === undefined ? undefined : addAbortListener(options.signal, () => terminate());
  try {
    await once(child, "close");
    if (state.timedOut || state.terminated) {
      signalChildTree("SIGKILL");
    }
    return {
      status: child.exitCode,
      signal: child.signalCode,
      timedOut: state.timedOut,
      stdout,
      stderr,
    };
  } finally {
    child.off("exit", onExit);
    activeNodeChildren.delete(child);
    clearTimeout(timer);
    clearTimeout(killTimer);
  }
}

export function cleanHostEnv(): NodeJS.ProcessEnv {
  const env = sanitizedEnv();
  if (process.env.PI_ROAM_FITCH_BRIDGE_DIR !== undefined) {
    env.PI_ROAM_FITCH_BRIDGE_DIR = process.env.PI_ROAM_FITCH_BRIDGE_DIR;
  }
  delete env.PI_PACKAGE_DIR;
  delete env.PI_FORK_DIR;
  delete env.PI_CODING_AGENT_DIR;
  delete env.PI_COMPAT_HOST;
  delete env.PI_HOST_INDEX;
  delete env.PI_HOST_CLI;
  delete env.NODE_OPTIONS;
  return env;
}

export function resolveDurableEntryFromTarget(targetRoot: string): string {
  const manifestPath = join(targetRoot, "package.json");
  const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifest = assertRecord(raw, manifestPath);
  const exportsField = manifest.exports;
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

export function resolveRoamPluginDir(targetRoot: string): string {
  const roamDir = join(targetRoot, "roam");
  const pluginJson = join(roamDir, "plugin.json");
  assert.ok(
    existsSync(pluginJson),
    `Target ${targetRoot} is missing roam/plugin.json (Lane 3 Roam plugin not present in this checkout/tarball).`,
  );
  return realpathSync(roamDir);
}

export function parseCellsArg(raw: string | undefined): readonly CellId[] {
  if (raw === undefined || raw.trim() === "" || raw.trim().toLowerCase() === "all") {
    return ALL_CELLS;
  }
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  assert.ok(parts.length > 0, "--cells must list at least one cell number (1-6)");
  const seen = new Set<CellId>();
  for (const part of parts) {
    assert.ok(/^[1-6]$/.test(part), `Invalid cell id "${part}"; expected 1, 2, 3, 4, 5, or 6`);
    const numeric = Number(part);
    if (
      numeric === 1 ||
      numeric === 2 ||
      numeric === 3 ||
      numeric === 4 ||
      numeric === 5 ||
      numeric === 6
    ) {
      seen.add(numeric);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

export async function prepareTarget(
  targetInput: string,
  packRequested: boolean,
  repoRoot: string,
  onCleanupDir?: (dir: string) => void,
  signal?: () => NodeJS.Signals | undefined,
): Promise<PreparedTarget> {
  const resolved = resolve(targetInput);
  assert.ok(existsSync(resolved), `Target path does not exist: ${resolved}`);
  const stats = statSync(resolved);
  const isTarballFile = stats.isFile() && resolved.endsWith(".tgz");
  if (!isTarballFile && !packRequested) {
    assert.ok(stats.isDirectory(), `Target must be a directory or .tgz tarball: ${resolved}`);
    const manifestPath = join(resolved, "package.json");
    assert.ok(existsSync(manifestPath), `Target directory lacks package.json: ${resolved}`);
    assert.ok(
      existsSync(join(resolved, "dist/index.js")),
      `Target directory lacks dist/index.js: ${resolved}. Run npm run build first.`,
    );
    return {
      packageRoot: realpathSync(resolved),
      packed: false,
      version: readPackageVersion(resolved),
      cleanupDir: undefined,
    };
  }
  return await installPackedTarget(resolved, isTarballFile, repoRoot, onCleanupDir, signal);
}

function npmSpawnSpec(args: readonly string[]): {
  readonly command: string;
  readonly args: readonly string[];
  readonly shell: boolean;
} {
  if (process.platform !== "win32") {
    return { command: "npm", args, shell: false };
  }
  const configured = process.env.npm_execpath;
  if (configured !== undefined) {
    const npmCli = resolve(configured);
    if (basename(npmCli).toLowerCase() === "npm-cli.js" && existsSync(npmCli)) {
      return { command: process.execPath, args: [npmCli, ...args], shell: false };
    }
  }
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(npmCli)) {
    return { command: process.execPath, args: [npmCli, ...args], shell: false };
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (directory === "") {
      continue;
    }
    const candidate = resolve(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(candidate)) {
      return { command: process.execPath, args: [candidate, ...args], shell: false };
    }
  }
  return {
    command: "npm.cmd",
    args: args.map((arg) => (/[\s"&|<>^()]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg)),
    shell: true,
  };
}

function throwIfSignaled(signal: (() => NodeJS.Signals | undefined) | undefined): void {
  const received = signal?.();
  if (received !== undefined) {
    throw new Error(`Cancelled by ${received}`);
  }
}

async function installPackedTarget(
  resolved: string,
  isTarballFile: boolean,
  repoRoot: string,
  onCleanupDir: ((dir: string) => void) | undefined,
  signal: (() => NodeJS.Signals | undefined) | undefined,
): Promise<PreparedTarget> {
  const stageDir = createShortTempDir("ps-6cell-pack-");
  onCleanupDir?.(stageDir);
  try {
    const packDir = join(stageDir, "pack");
    const installDir = join(stageDir, "install");
    const npmTmpDir = join(stageDir, "tmp");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(installDir, { recursive: true });
    mkdirSync(npmTmpDir, { recursive: true });
    const npmEnv = { ...process.env, TMPDIR: npmTmpDir, TEMP: npmTmpDir, TMP: npmTmpDir };
    let tarballPath: string;
    if (isTarballFile) {
      tarballPath = join(packDir, "candidate.tgz");
      cpSync(resolved, tarballPath);
    } else {
      throwIfSignaled(signal);
      const packSpec = npmSpawnSpec(["pack", "--json", "--pack-destination", packDir]);
      const packRes = await runNodeChild(packSpec.args, {
        command: packSpec.command,
        shell: packSpec.shell,
        cwd: resolved,
        env: npmEnv,
        timeoutMs: 120_000,
      });
      assert.equal(packRes.status, 0, `npm pack failed:\n${packRes.stdout}\n${packRes.stderr}`);
      const parsed: unknown = JSON.parse(packRes.stdout);
      const entries = isRecord(parsed)
        ? Object.values(parsed)
        : assertArray(parsed, "npm pack output");
      const first = assertRecord(entries[0], "npm pack first entry");
      const filename = assertString(first.filename, "npm pack filename");
      tarballPath = join(packDir, filename);
    }
    writeFileSync(
      join(installDir, "package.json"),
      JSON.stringify({ name: "ps-6cell-packed-consumer", private: true, type: "module" }),
    );
    throwIfSignaled(signal);
    const installSpec = npmSpawnSpec([
      "install",
      "--ignore-scripts",
      "--omit=dev",
      "--legacy-peer-deps",
      "--no-audit",
      "--no-fund",
      tarballPath,
    ]);
    const installRes = await runNodeChild(installSpec.args, {
      command: installSpec.command,
      shell: installSpec.shell,
      cwd: installDir,
      env: npmEnv,
      timeoutMs: 120_000,
    });
    assert.equal(
      installRes.status,
      0,
      `npm install packed tarball failed:\n${installRes.stdout}\n${installRes.stderr}`,
    );
    const packageRoot = realpathSync(join(installDir, "node_modules/@fitchmultz/pi-subagents"));
    // Chord plugin bundling resolves runtime dependencies (such as @earendil-works/pi-schema)
    // from node_modules inside the package folder rather than hoisted parent node_modules.
    const standaloneRoot = join(stageDir, "standalone");
    cpSync(packageRoot, standaloneRoot, { recursive: true });
    const standaloneManifestPath = join(standaloneRoot, "package.json");
    const rawStandaloneManifest = readFileSync(standaloneManifestPath, "utf8");
    const parsedStandalone: unknown = JSON.parse(rawStandaloneManifest);
    const standaloneManifest = assertRecord(parsedStandalone, standaloneManifestPath);
    const { devDependencies: _devDeps, ...runtimeOnlyManifest } = standaloneManifest;
    writeFileSync(standaloneManifestPath, `${JSON.stringify(runtimeOnlyManifest, null, 2)}\n`);
    try {
      throwIfSignaled(signal);
      const standaloneSpec = npmSpawnSpec([
        "install",
        "--ignore-scripts",
        "--omit=dev",
        "--legacy-peer-deps",
        "--no-audit",
        "--no-fund",
      ]);
      const standaloneInstall = await runNodeChild(standaloneSpec.args, {
        command: standaloneSpec.command,
        shell: standaloneSpec.shell,
        cwd: standaloneRoot,
        env: npmEnv,
        timeoutMs: 120_000,
      });
      assert.equal(
        standaloneInstall.status,
        0,
        `standalone runtime install failed:\n${standaloneInstall.stdout}\n${standaloneInstall.stderr}`,
      );
    } finally {
      writeFileSync(standaloneManifestPath, rawStandaloneManifest);
    }
    const finalRoot = realpathSync(standaloneRoot);
    assert.ok(
      existsSync(join(finalRoot, "dist/index.js")),
      `Installed packed tarball missing dist/index.js in ${finalRoot}`,
    );
    for (const dir of [join(installDir, "node_modules"), join(finalRoot, "node_modules")]) {
      for (const forbidden of [
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-durable",
        "@earendil-works/pi-roam",
        "@earendil-works/chord",
        "typebox",
      ]) {
        assert.equal(
          existsSync(join(dir, forbidden)),
          false,
          `Runtime-only packed install must not shadow host dependency ${forbidden}`,
        );
      }
    }
    return {
      packageRoot: finalRoot,
      packed: true,
      version: readPackageVersion(finalRoot),
      cleanupDir: stageDir,
    };
  } catch (error) {
    if (onCleanupDir === undefined) {
      removeTempDir(stageDir);
    }
    throw new Error(
      `Failed preparing packed target from ${resolved} (repo ${repoRoot}): ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

export function resolveOfficialBaseHost(repoRoot: string): OfficialBaseHost {
  const basePath = join(repoRoot, "node_modules/@earendil-works/pi-coding-agent");
  assert.ok(existsSync(basePath), `Official Pi base package not found at ${basePath}`);
  return { baseRoot: realpathSync(basePath) };
}

export function resolveFitchBaseHost(
  hostsDir: string,
  explicitForkDir: string | undefined,
): FitchBaseHost {
  const scratchCodingAgent = join(hostsDir, "fitch-fork/packages/coding-agent");
  const forkCandidate =
    explicitForkDir ??
    (existsSync(join(scratchCodingAgent, "dist/index.js")) ? scratchCodingAgent : undefined);
  const resolvedFork = resolveFork(forkCandidate);
  return {
    baseRoot: realpathSync(resolvedFork.root),
    commit: resolvedFork.commit,
  };
}

export function resolveOfficialDurableHost(hostsDir: string): DurableHostPaths {
  const hostDir = join(hostsDir, "official");
  assert.ok(
    existsSync(hostDir),
    `Official companion host directory not found at ${hostDir}. Provision @earendil-works/pi-durable@1.12.0 there.`,
  );
  const realHostDir = realpathSync(hostDir);
  const durableRoot = join(realHostDir, "node_modules/@earendil-works/pi-durable");
  assert.ok(
    existsSync(durableRoot),
    `Official Durable package not found at ${durableRoot}. Provision @earendil-works/pi-durable@1.12.0 there.`,
  );
  return {
    durableRoot: realpathSync(durableRoot),
    expectedAncestor: realpathSync(join(realHostDir, "node_modules/@earendil-works")),
  };
}

export function resolveOfficialRoamHost(hostsDir: string): RoamHostPaths {
  const hostDir = join(hostsDir, "official");
  assert.ok(
    existsSync(hostDir),
    `Official companion host directory not found at ${hostDir}. Provision @earendil-works/pi-roam@1.12.0 there.`,
  );
  const realHostDir = realpathSync(hostDir);
  const roamRootPath = join(realHostDir, "node_modules/@earendil-works/pi-roam");
  assert.ok(
    existsSync(roamRootPath),
    `Official Roam package not found at ${roamRootPath}. Provision @earendil-works/pi-roam@1.12.0 there.`,
  );
  const roamCli = join(realHostDir, "node_modules/.bin/pi-roam");
  assert.ok(
    existsSync(roamCli),
    `Official Roam CLI not found at ${roamCli}. Provision @earendil-works/pi-roam@1.12.0 there.`,
  );
  return {
    roamRoot: realpathSync(roamRootPath),
    roamCli,
    expectedAncestor: realpathSync(join(realHostDir, "node_modules/@earendil-works")),
  };
}

export function resolveFitchDurableHost(hostsDir: string): DurableHostPaths {
  const forkDir = join(hostsDir, "fitch-fork");
  assert.ok(
    existsSync(forkDir),
    `Fitch fork companion host directory not found at ${forkDir}. Provision a fresh built pi-fork copy there.`,
  );
  const realForkDir = realpathSync(forkDir);
  const durableRoot = join(realForkDir, "packages/durable");
  assert.ok(
    existsSync(durableRoot),
    `Fitch Durable package not found at ${durableRoot}. Provision a fresh built pi-fork copy at ${forkDir}.`,
  );
  return {
    durableRoot: realpathSync(durableRoot),
    expectedAncestor: realForkDir,
  };
}

export function resolveFitchRoamHost(hostsDir: string): RoamHostPaths {
  const forkDir = join(hostsDir, "fitch-fork");
  assert.ok(
    existsSync(forkDir),
    `Fitch fork companion host directory not found at ${forkDir}. Provision a fresh built pi-fork copy there.`,
  );
  const realForkDir = realpathSync(forkDir);
  const roamRootPath = join(realForkDir, "apps/roam");
  assert.ok(
    existsSync(roamRootPath),
    `Fitch Roam package not found at ${roamRootPath}. Provision a fresh built pi-fork copy at ${forkDir}.`,
  );
  const roamRoot = realpathSync(roamRootPath);
  const roamCli = join(roamRoot, "dist/pi-roam.js");
  assert.ok(
    existsSync(roamCli),
    `Fitch Roam CLI not built at ${roamCli}. Build the pi-fork Roam app.`,
  );
  return {
    roamRoot,
    roamCli: realpathSync(roamCli),
    expectedAncestor: realForkDir,
  };
}

export async function runCheck(
  checks: CellCheckResult[],
  name: string,
  fn: () => Promise<string | undefined>,
): Promise<void> {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    checks.push({
      name,
      passed: true,
      durationMs: Date.now() - startedAt,
      ...(typeof detail === "string" ? { detail } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : errorMessage(error);
    checks.push({
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: message,
    });
    throw error;
  }
}

export function writeReportFile(filePath: string | undefined, report: CellReport): void {
  if (filePath === undefined || filePath === "") {
    return;
  }
  writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`);
}
