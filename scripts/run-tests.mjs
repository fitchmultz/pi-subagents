#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

// ponytail: integration is sized for the 3-vCPU macOS hosted runner, where the suite takes
// about 840-910 s; lower it once the test campaign shrinks the suite.
const DEFAULT_TIMEOUT_MS = { unit: 300_000, integration: 1_200_000 };

function usage() {
  console.log(
    `Usage: node scripts/run-tests.mjs [unit|integration|all] [--timeout-ms <ms>]\n\nRuns the local TypeScript test suites through Node's test runner.\n\nModes:\n  unit         Run test/unit/*.test.ts\n  integration  Run test/integration/*.test.ts\n  all          Run unit, then integration\n\nOptions:\n  --timeout-ms <ms>  Per-suite watchdog timeout in milliseconds\n  -h, --help         Show this help\n\nEnvironment:\n  PI_TEST_TIMEOUT_MS  Per-suite timeout when --timeout-ms is omitted (default: unit 300000, integration 1200000)\n\nExit codes:\n  0  selected suite(s) passed\n  1  tests failed, timed out, or could not start\n  2  invalid arguments`,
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
 * @param {number} index
 * @returns {string}
 */
function requiredValue(argv, index) {
  const value = argv[index];
  if (value === undefined || value === "") {
    console.error("--timeout-ms requires a value");
    process.exit(2);
  }
  return value;
}

function initialTimeout() {
  const env = process.env.PI_TEST_TIMEOUT_MS;
  return env !== undefined && env !== ""
    ? parsePositiveInteger(env, "PI_TEST_TIMEOUT_MS")
    : undefined;
}

function parseArgs(/** @type {string[]} */ argv) {
  let mode = "unit";
  let timeoutMs = initialTimeout();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }
    if (arg === "--timeout-ms") {
      timeoutMs = parsePositiveInteger(requiredValue(argv, index + 1), "--timeout-ms");
      index += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parsePositiveInteger(arg.slice("--timeout-ms=".length), "--timeout-ms");
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
    mode = arg;
  }

  if (!["unit", "integration", "all"].includes(mode)) {
    console.error(`Unknown mode: ${mode}`);
    usage();
    process.exit(2);
  }

  return { mode, timeoutMs };
}

function testFiles(/** @type {string} */ dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => join(dir, name));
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
 * @param {number} timeoutMs
 * @param {number} [concurrency]
 */
function runNodeTest(label, files, timeoutMs, concurrency) {
  const args = [
    ...(concurrency !== undefined && concurrency !== 0
      ? [`--test-concurrency=${concurrency}`]
      : []),
    "--test",
    ...files,
  ];
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(
    join(process.platform === "android" ? tmpdir() : "/tmp", "pi-subagents-"),
  );
  const env = sanitizedEnv();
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

const { mode, timeoutMs } = parseArgs(process.argv.slice(2));
const unit = () =>
  runNodeTest("unit tests", testFiles("test/unit"), timeoutMs ?? DEFAULT_TIMEOUT_MS.unit);
const integration = () =>
  runNodeTest(
    "integration tests",
    testFiles("test/integration"),
    timeoutMs ?? DEFAULT_TIMEOUT_MS.integration,
    Math.min(4, Math.max(1, availableParallelism())),
  );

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
