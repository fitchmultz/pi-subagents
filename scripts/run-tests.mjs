#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { globSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isChildTreeAlive, trySignalChildTree } from "../src/shared/post-exit-stdio-guard.ts";
import { errorMessage, hasErrorCode, isRecord } from "../src/shared/unknown.ts";
import { resolveFork, sanitizedEnv } from "./fork-host.mjs";

const DEFAULT_TIMEOUT_MS = { unit: 300_000, integration: 1_200_000 };
// Node's setTimeout clamps larger delays to 1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647;

function usage() {
  console.log(
    `Usage: node scripts/run-tests.mjs [unit|integration|all] [options] [test files...]\n\nRuns the local TypeScript test suites through Node's test runner.\n\nModes:\n  unit         Run test/unit/*.test.ts by default\n  integration  Run test/integration/*.test.ts by default\n  all          Run unit, then integration (no explicit files)\n\nOptions:\n  --shard <i/n>      Run shard i of n (1-based) in unit or integration mode\n  --timeout-ms <ms>  Per-suite watchdog in milliseconds, 1 to ${MAX_TIMEOUT_MS}\n  --fork             Run unit tests against Fitch Pi instead of the project dependencies\n  --fork-dir <path>  Select a built Fitch Pi checkout or package directory (implies --fork)\n  -h, --help         Show this help\n\nEnvironment:\n  PI_FORK_DIR         Fork directory when --fork-dir is omitted (default: pi --build-info)\n  PI_TEST_TIMEOUT_MS  Per-suite timeout when --timeout-ms is omitted (default: unit 300000, integration 1200000)\n\nExit codes:\n  0  selected suite(s) passed\n  1  tests failed, timed out, or could not start\n  2  invalid arguments`,
  );
}

function parsePositiveInteger(/** @type {string} */ value, /** @type {string} */ source) {
  if (!/^\d+$/.test(value)) {
    console.error(`${source} must be a positive integer number of milliseconds, got: ${value}`);
    process.exit(2);
  }
  const parsed = Number(value);
  if (parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
    console.error(`${source} must be between 1 and ${MAX_TIMEOUT_MS} milliseconds, got: ${value}`);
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
  const env = process.env["PI_TEST_TIMEOUT_MS"];
  return env !== undefined && env !== ""
    ? parsePositiveInteger(env, "PI_TEST_TIMEOUT_MS")
    : undefined;
}

function forkTestEnv(/** @type {string | undefined} */ forkDir) {
  try {
    const { root, index, cli, version, commit } = resolveFork(forkDir);
    const hook = new URL("./fork-host-hook.mjs", import.meta.url);
    const revision = commit === null ? "" : ` (${commit})`;
    console.log(`Fitch Pi ${version}${revision} at ${root}`);
    return {
      PI_COMPAT_HOST: "fork",
      PI_HOST_INDEX: index,
      PI_HOST_CLI: cli,
      PI_PACKAGE_DIR: root,
      PI_FORK_DIR: root,
      NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} --import=${hook.href}`.trim(),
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

function expandUnitFiles(/** @type {string[]} */ patterns) {
  /** @type {string[]} */
  const files = [];
  const seen = new Set();
  for (const pattern of patterns) {
    const matches = globSync(resolve(pattern))
      .filter((file) => {
        try {
          return statSync(file).isFile();
        } catch {
          return false;
        }
      })
      .sort();
    if (matches.length === 0) {
      console.error(`No unit test files matched: ${pattern}`);
      process.exit(1);
    }
    for (const file of matches) {
      if (!seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    }
  }
  return files;
}

// Approximate seconds for the slow files from the official and fork CI logs.
// Discovery controls membership; unlisted files share the short-job estimate.
const priorities = new Map([
  ["single-agent-runtime-receipts", 48],
  ["single-agent-configuration", 42],
  ["single-agent-runtime-death", 42],
  ["single-agent-runtime-features", 42],
  ["single-agent-lifecycle", 41],
  ["agent-observation", 41],
  ["single-agent-control", 39],
  ["single-agent-runtime-journals", 38],
  ["single-agent-parking", 33],
  ["single-agent-parking-boundaries", 31],
  ["intercom-bridge-wake-budget", 26],
  ["intercom-deadlines", 23],
  ["agent-delegation-core", 22],
  ["real-pi-smoke-cleanup", 20],
  ["suite-runner", 19],
  ["pi-intercom-agy-delegation", 13],
  ["pi-intercom-namespace", 13],
  ["intercom-bridge-mailbox", 11],
  ["agent-runner-recovery", 11],
  ["agent-observe-native", 11],
  ["pi-intercom-harnesses-delegation", 11],
  ["pi-intercom-native-replay-reload", 11],
  ["pi-intercom-native-replay-passive-devices-bootstrap", 10],
  ["intercom-activate", 30],
  ["agent-persistent", 17],
  ["agent-continue-model", 14],
  ["agent-preflight-worker", 13],
  ["pi-intercom-codex-process-contract", 12],
  ["pi-intercom-git-checkout", 12],
  ["lazy-factory-startup", 10],
  ["build-script-swap", 9],
  ["journal-reader", 6],
]);
const weight = (/** @type {string} */ file) => priorities.get(basename(file, ".test.ts")) ?? 3;
const longestFirst = (/** @type {string} */ a, /** @type {string} */ b) => weight(b) - weight(a);

/**
 * @param {"unit" | "integration"} suite
 * @param {string[]} files
 * @param {string | undefined} shard
 */
function selectFiles(suite, files, shard) {
  const ordered = files.sort(longestFirst);
  if (shard === undefined) {
    return ordered;
  }
  const [index = 0, total = 0] = shard.split("/").map(Number);
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || index > total || total > ordered.length) {
    console.error(`Expected --shard i/n with 1 <= i <= n <= ${suite} file count.`);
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

/** @param {Record<string, unknown>} message */
function suiteStart(message) {
  const { childPid, tempRoot } = message;
  if (
    typeof childPid === "number" &&
    Number.isSafeInteger(childPid) &&
    childPid > 1 &&
    childPid !== process.pid &&
    typeof tempRoot === "string" &&
    tempRoot !== ""
  ) {
    return { childPid, tempRoot };
  }
  return null;
}

async function stopAbandonedChild(/** @type {number} */ childPid) {
  const child = {
    pid: childPid,
    kill: (/** @type {NodeJS.Signals | number | undefined} */ signal) => {
      try {
        return process.kill(childPid, signal);
      } catch (error) {
        if (!hasErrorCode(error, "ESRCH")) {
          console.error(`Could not signal abandoned suite ${childPid}: ${errorMessage(error)}`);
        }
        return false;
      }
    },
  };
  trySignalChildTree(child, "SIGKILL");
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isChildTreeAlive(child)) {
    await delay(10);
  }
}

/**
 * @param {NonNullable<ReturnType<typeof suiteStart>>} started
 * @param {boolean} childClosed
 */
async function cleanupAbandonedSuite({ childPid, tempRoot }, childClosed) {
  if (!childClosed) {
    await stopAbandonedChild(childPid);
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error(`Could not remove ${tempRoot}: ${errorMessage(error)}`);
  }
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} hostEnv
 * @param {number} timeoutMs
 */
async function runSuite(args, hostEnv, timeoutMs) {
  const env = { ...sanitizedEnv(), ...hostEnv };
  delete env["PI_CODING_AGENT_DIR"];
  /** @type {NodeJS.Signals | undefined} */
  let interrupted;
  const state = {
    stopping: false,
    suiteExited: false,
    childClosed: false,
    cleaned: false,
    started: /** @type {ReturnType<typeof suiteStart>} */ (null),
  };
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let supervisor;
  const terminate = () => {
    if (state.suiteExited) {
      return;
    }
    state.stopping = true;
    if (supervisor?.connected === true) {
      supervisor.send({ action: "terminate" }, (error) => {
        if (error !== null) {
          return;
        }
      });
    }
  };
  const interrupt = (/** @type {NodeJS.Signals} */ signal) => {
    interrupted ??= signal;
    terminate();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("SIGHUP", interrupt);
  /** @type {NodeJS.Timeout | undefined} */
  let timeout;
  try {
    const script = join(import.meta.dirname, "run-tests-supervisor.mjs");
    supervisor = spawn(process.execPath, [script, ...args], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env,
      detached: process.platform !== "win32",
    });
    /** @param {unknown} message */
    const receive = (message) => {
      if (!isRecord(message)) {
        return;
      }
      if (message["action"] === "started") {
        state.started = suiteStart(message);
      } else if (message["action"] === "exited") {
        clearTimeout(timeout);
        state.childClosed = true;
        state.suiteExited = message["stopped"] !== true;
      } else if (message["action"] === "cleaned") {
        state.cleaned = true;
      }
    };
    supervisor.on("message", receive);
    timeout = setTimeout(terminate, timeoutMs);
    await once(supervisor, "close");
    clearTimeout(timeout);
    if (!state.cleaned && supervisor.signalCode !== null && state.started !== null) {
      await cleanupAbandonedSuite(state.started, state.childClosed);
    }
    return {
      status: supervisor.exitCode,
      signal: supervisor.signalCode,
      timedOut: state.stopping && !state.suiteExited,
    };
  } finally {
    clearTimeout(timeout);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    process.off("SIGHUP", interrupt);
    if (interrupted !== undefined) {
      process.kill(process.pid, interrupted);
    }
  }
}

/**
 * @param {string} label
 * @param {string[]} args
 * @param {{ timeoutMs: number, hostEnv: NodeJS.ProcessEnv }} options
 */
async function runNodeTest(label, args, { timeoutMs, hostEnv }) {
  const startedAt = Date.now();
  let result;
  try {
    result = await runSuite(args, hostEnv, timeoutMs);
  } catch (error) {
    console.error(
      `Failed to start ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  const elapsedMs = Date.now() - startedAt;
  if (result.timedOut) {
    console.error(`${label} timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms).`);
    console.error(`Command: ${process.execPath} ${args.join(" ")}`);
    console.error("Set PI_TEST_TIMEOUT_MS or pass --timeout-ms <ms> to adjust the local watchdog.");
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
if (values.shard !== undefined && mode === "all") {
  console.error("--shard requires unit or integration mode.");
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
const explicitUnitFiles = mode === "unit" && files.length > 0 ? expandUnitFiles(files) : undefined;
const hostEnv = useFork ? forkTestEnv(values["fork-dir"]) : {};
const runner = join(import.meta.dirname, "run-suite.mjs");
const unit = () => {
  const selected = selectFiles(
    "unit",
    explicitUnitFiles ?? testFiles("test/unit", []),
    values.shard,
  );
  return runNodeTest(
    "unit tests",
    explicitUnitFiles === undefined ? [runner, "unit", ...selected] : ["--test", ...selected],
    {
      timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS.unit,
      hostEnv,
    },
  );
};
const integration = () =>
  runNodeTest(
    "integration tests",
    [
      runner,
      "integration",
      ...selectFiles("integration", testFiles("test/integration", files), values.shard),
    ],
    {
      timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS.integration,
      hostEnv,
    },
  );

let status;
switch (mode) {
  case "unit":
    status = await unit();
    break;
  case "integration":
    status = await integration();
    break;
  case "all":
    status = await unit();
    if (status === 0) {
      status = await integration();
    }
    break;
}

process.exit(status);
