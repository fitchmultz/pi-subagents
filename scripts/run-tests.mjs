#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isRecord } from "../src/shared/unknown.ts";

const DEFAULT_TIMEOUT_MS = { unit: 300_000, integration: 1_200_000 };

function usage() {
  console.log(
    `Usage: node scripts/run-tests.mjs [unit|integration|all] [options] [test files...]\n\nRuns the local TypeScript test suites through Node's test runner.\n\nModes:\n  unit         Run test/unit/*.test.ts by default\n  integration  Run test/integration/*.test.ts by default\n  all          Run unit, then integration (no explicit files)\n\nOptions:\n  --shard <i/n>      Run integration shard i of n (1-based)\n  --timeout-ms <ms>  Per-suite watchdog timeout in milliseconds\n  --fork             Run unit tests against Fitch Pi instead of the project dependencies\n  --fork-dir <path>  Select a built Fitch Pi checkout or package directory (implies --fork)\n  -h, --help         Show this help\n\nEnvironment:\n  PI_FORK_DIR         Fork directory when --fork-dir is omitted (default: pi --build-info)\n  PI_TEST_TIMEOUT_MS  Per-suite timeout when --timeout-ms is omitted (default: unit 300000, integration 1200000)\n\nExit codes:\n  0  selected suite(s) passed\n  1  tests failed, timed out, or could not start\n  2  invalid arguments`,
  );
}

function parsePositiveInteger(/** @type {string} */ value, /** @type {string} */ source) {
  if (!/^\d+$/.test(value)) {
    console.error(`${source} must be a positive integer number of milliseconds, got: ${value}`);
    process.exit(2);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.error(
      `${source} must be a positive safe integer number of milliseconds, got: ${value}`,
    );
    process.exit(2);
  }
  return parsed;
}

/**
 * @param {string[]} argv
 */
function parseCommandLine(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        shard: { type: "string" },
        "timeout-ms": { type: "string" },
        fork: { type: "boolean" },
        "fork-dir": { type: "string" },
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

function initialTimeout() {
  const env = process.env.PI_TEST_TIMEOUT_MS;
  return env !== undefined && env !== ""
    ? parsePositiveInteger(env, "PI_TEST_TIMEOUT_MS")
    : undefined;
}

function parseBuildInfo(/** @type {string} */ stdout) {
  try {
    /** @type {unknown} */
    const info = JSON.parse(stdout);
    if (
      isRecord(info) &&
      isRecord(info.package) &&
      info.package.name === "@earendil-works/pi-coding-agent" &&
      typeof info.package.path === "string" &&
      "fork" in info
    ) {
      const commit =
        isRecord(info.fork) && typeof info.fork.commit === "string" && info.fork.commit !== ""
          ? info.fork.commit
          : null;
      return { root: info.package.path, commit };
    }
  } catch {
    // Official Pi or non-Pi binaries do not emit Fitch Pi's JSON --build-info payload.
  }
  return null;
}

function probeBuildInfo(
  /** @type {string} */ command,
  /** @type {string[]} */ args,
  /** @type {NodeJS.ProcessEnv} */ baseEnv,
) {
  const probeRoot = mkdtempSync(
    join(process.platform === "android" ? tmpdir() : "/tmp", "pi-fork-probe-"),
  );
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      env: {
        ...baseEnv,
        PI_CODING_AGENT_DIR: join(probeRoot, "agent"),
        PI_INTERCOM_RUNTIME_DIR: join(probeRoot, "ic"),
        PI_OFFLINE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return result.status === 0 ? parseBuildInfo(result.stdout) : null;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

function installedFork() {
  // npm prepends the project's official Pi binary. Discover Pi on the rest of PATH.
  const localBin = fileURLToPath(new URL("../node_modules/.bin", import.meta.url));
  const path = process.env.PATH?.split(delimiter)
    .filter((directory) => resolve(directory) !== localBin)
    .join(delimiter);
  const parsed = probeBuildInfo("pi", ["--build-info"], { ...process.env, PATH: path });
  return parsed !== null && parsed.commit !== null ? parsed : null;
}

function builtFork(/** @type {string} */ dir) {
  const workspacePackage = join(dir, "packages/coding-agent");
  const root = realpathSync(
    existsSync(join(workspacePackage, "package.json")) ? workspacePackage : dir,
  );
  const index = join(root, "dist/index.js");
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (
    !isRecord(manifest) ||
    manifest.name !== "@earendil-works/pi-coding-agent" ||
    typeof manifest.version !== "string" ||
    !isRecord(manifest.bin) ||
    typeof manifest.bin.pi !== "string" ||
    !existsSync(index)
  ) {
    throw new Error(`Not a built pi-coding-agent package: ${root}`);
  }
  const cli = realpathSync(join(root, manifest.bin.pi));
  // Official Pi rejects --build-info; Fitch Pi releases and built checkouts emit JSON build info.
  const buildInfo = probeBuildInfo(process.execPath, [cli, "--build-info"], sanitizedEnv());
  if (buildInfo === null) {
    throw new Error(`Selected package is not a Fitch Pi build (--build-info failed): ${root}`);
  }
  return { root, index, cli, version: manifest.version, commit: buildInfo.commit };
}

function resolveForkTarget(/** @type {string | undefined} */ forkDir) {
  if (forkDir === "") {
    throw new Error("--fork-dir must be a non-empty path.");
  }
  if (forkDir !== undefined) {
    return { dir: forkDir, installedCommit: null };
  }
  const installed = installedFork();
  if (installed === null) {
    throw new Error("No Fitch Pi package found through `pi --build-info`.");
  }
  return { dir: installed.root, installedCommit: installed.commit };
}

function forkTestEnv(/** @type {string | undefined} */ forkDir) {
  try {
    const { dir, installedCommit } = resolveForkTarget(forkDir);
    const { root, index, cli, version, commit } = builtFork(dir);
    const hook = new URL("./fork-host-hook.mjs", import.meta.url);
    const resolvedCommit = commit ?? installedCommit;
    const revision = resolvedCommit === null ? "" : ` (${resolvedCommit})`;
    console.log(`Fitch Pi ${version}${revision} at ${root}`);
    return {
      PI_COMPAT_HOST: "fork",
      PI_HOST_INDEX: index,
      PI_HOST_CLI: cli,
      PI_PACKAGE_DIR: root,
      PI_FORK_DIR: root,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook.href}`.trim(),
    };
  } catch (error) {
    console.error(
      `Cannot run tests with Fitch Pi: ${error instanceof Error ? error.message : String(error)}\nInstall Fitch Pi or select a built checkout or package with --fork-dir or PI_FORK_DIR.`,
    );
    process.exit(1);
  }
}

function testFiles(/** @type {string} */ dir, /** @type {string[]} */ files) {
  if (files.length > 0) {
    return files.map((file) => resolve(file));
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => join(dir, name));
}

// Approximate relative costs. Discovery, not this list, determines suite membership.
const priorities = new Map([
  ["single-agent-runtime-journals", 45],
  ["single-agent-control", 40],
  ["single-agent-runtime-death", 35],
  ["single-agent-lifecycle", 32],
  ["single-agent-configuration", 30],
  ["single-agent-parking", 28],
  ["single-agent-runtime-features", 24],
  ["pi-intercom-native-replay", 22],
  ["real-pi-smoke-cleanup", 18],
  ["pi-intercom-broker", 16],
  ["overseer-runner", 14],
  ["agent-observe", 12],
  ["pi-intercom-runtime", 10],
]);
const weight = (/** @type {string} */ file) => priorities.get(basename(file, ".test.ts")) ?? 3;

function integrationFiles(/** @type {string[]} */ files, /** @type {string | undefined} */ shard) {
  const ordered = testFiles("test/integration", files).sort((a, b) => weight(b) - weight(a));
  if (shard === undefined) {
    return ordered;
  }
  const [index = 0, total = 0] = shard.split("/").map(Number);
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || index > total || total > ordered.length) {
    console.error("Expected --shard i/n with 1 <= i <= n <= integration file count.");
    process.exit(2);
  }
  const bins = Array.from({ length: total }, () => ({
    cost: 0,
    files: /** @type {string[]} */ ([]),
  }));
  for (const file of ordered) {
    const lightest = bins.reduce((a, b) => (a.cost <= b.cost ? a : b));
    lightest.files.push(file);
    lightest.cost += weight(file);
  }
  return bins[index - 1]?.files ?? [];
}

function sanitizedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("PI_SUBAGENT_") ||
      key.startsWith("PI_INTERCOM_") ||
      key.endsWith("_API_KEY") ||
      key === "ANTHROPIC_AUTH_TOKEN" ||
      key === "HF_TOKEN"
    ) {
      delete env[key];
    }
  }
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_RESTART_SOCKET;
  return env;
}

/**
 * @param {string} label
 * @param {string[]} files
 * @param {{ timeoutMs: number, hostEnv: NodeJS.ProcessEnv, integration?: boolean }} options
 */
function runNodeTest(label, files, { timeoutMs, hostEnv, integration = false }) {
  const args = [
    integration ? join(import.meta.dirname, "run-integration.mjs") : "--test",
    ...files,
  ];
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(
    join(process.platform === "android" ? tmpdir() : "/tmp", "pi-subagents-"),
  );
  const env = { ...sanitizedEnv(), ...hostEnv };
  env.PI_SUBAGENTS_TEST_SUITE_HOME = tempRoot;
  env.PI_INTERCOM_RUNTIME_DIR = join(tempRoot, "ic");
  env.HOME = tempRoot;
  delete env.PI_CODING_AGENT_DIR;
  let result;
  try {
    result = spawnSync(process.execPath, args, {
      stdio: "inherit",
      env,
      timeout: timeoutMs,
      killSignal: "SIGTERM",
    });
  } finally {
    // Children of a killed runner can still be writing here; cleanup must not hide the timeout report.
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.error(
        `Could not remove ${tempRoot}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      );
    }
  }
  const elapsedMs = Date.now() - startedAt;
  if (result.error) {
    if (/** @type {NodeJS.ErrnoException} */ (result.error).code === "ETIMEDOUT") {
      console.error(`${label} timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms).`);
      console.error(`Command: ${process.execPath} ${args.join(" ")}`);
      console.error(
        "Set PI_TEST_TIMEOUT_MS or pass --timeout-ms <ms> to adjust the local watchdog.",
      );
      return 1;
    }
    console.error(`Failed to start ${label}: ${result.error.message}`);
    return 1;
  }
  if (result.signal !== null) {
    console.error(`${label} exited due to signal ${result.signal} after ${elapsedMs}ms.`);
    console.error(`Command: ${process.execPath} ${args.join(" ")}`);
    return 1;
  }
  return result.status ?? 1;
}

const {
  values,
  positionals: [mode = "unit", ...files],
} = parseCommandLine(process.argv.slice(2));
if (values.help === true) {
  usage();
  process.exit(0);
}
if (mode !== "unit" && mode !== "integration" && mode !== "all") {
  console.error(`Unknown mode: ${mode}`);
  process.exit(2);
}
if (mode === "all" && files.length > 0) {
  console.error("Select unit or integration when passing test files.");
  process.exit(2);
}
if (values.shard !== undefined && mode !== "integration") {
  console.error("--shard requires integration mode.");
  process.exit(2);
}
const useFork = values.fork === true || values["fork-dir"] !== undefined;
if (useFork && mode !== "unit") {
  console.error(
    "Local --fork runs unit tests only; use `npm run check:compat` or hosted CI for full fork qualification.",
  );
  process.exit(2);
}
const timeout = values["timeout-ms"];
const timeoutMs =
  timeout === undefined ? initialTimeout() : parsePositiveInteger(timeout, "--timeout-ms");
const hostEnv = useFork ? forkTestEnv(values["fork-dir"] ?? process.env.PI_FORK_DIR) : {};
const unit = () =>
  runNodeTest("unit tests", testFiles("test/unit", files), {
    timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS.unit,
    hostEnv,
  });
const integration = () =>
  runNodeTest("integration tests", integrationFiles(files, values.shard), {
    timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS.integration,
    hostEnv,
    integration: true,
  });

let status;
switch (mode) {
  case "unit":
    status = unit();
    break;
  case "integration":
    status = integration();
    break;
  case "all":
    status = unit();
    if (status === 0) {
      status = integration();
    }
    break;
}

process.exit(status);
