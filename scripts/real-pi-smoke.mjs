#!/usr/bin/env node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { runLiveSmoke } from "./real-pi-live.mjs";
import { SmokeProcesses } from "./real-pi-processes.mjs";
import assert from "node:assert/strict";
import { isRecord, isUnknownArray } from "../src/shared/unknown.ts";
import { providerAuthEnv } from "./fork-host.mjs";
import { isolatedSmokeEnv } from "./smoke-env.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const smokeTestRoot = process.env["PI_REAL_SMOKE_TEST_ROOT"];
const DEFAULT_TEMP_PARENT =
  process.platform === "android" || process.platform === "win32" ? tmpdir() : "/tmp";
const TEMP_PARENT =
  smokeTestRoot !== undefined && smokeTestRoot !== "" ? smokeTestRoot : DEFAULT_TEMP_PARENT;

function usage() {
  console.log(
    `Usage: node scripts/real-pi-smoke.mjs [--llm] [--llm-full] [--keep-temp] [--timeout-ms <ms>]\n\nRuns an opt-in real Pi package smoke for this checkout. It uses an isolated\ntemporary Pi home, installs the single pi-subagents package with bundled intercom, verifies pi list,\nand loads the single compiled entry. It does not install pi-fitch-kit, publish anything,\nor create GitHub Actions.\n\nOptions:\n  --llm             Also run live model-backed intercom, list, and delegate prompts in a persistent RPC main\n                    that stays open until each launch receipt's completion notification resumes it\n  --llm-full        Also verify forked completion context and saved-conversation continuation\n  --keep-temp       Keep the isolated temporary home for debugging\n  --timeout-ms <ms> Per-command timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})\n  -h, --help        Show this help\n\nEnvironment:\n  PI_REAL_SMOKE_AUTH_AGENT_DIR     Source Pi agent dir for auth.json/models.json during --llm (default: ~/.pi/agent)\n  PI_REAL_SMOKE_MODEL              Model passed to live --llm smoke prompts, e.g. openai/gpt-6.3-astra\n  PI_REAL_SMOKE_PROVIDER           Provider passed to live --llm smoke prompts\n  --llm restores *_API_KEY, ANTHROPIC_AUTH_TOKEN, and HF_TOKEN from the parent environment for live smoke prompts.\n\nExit codes:\n  0  real Pi smoke passed\n  1  install/list/live smoke failed\n  2  invalid arguments`,
  );
}

function parsePositiveInteger(/** @type {string} */ value, /** @type {string} */ source) {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${source} must be a positive integer, got ${value}`);
  }
  const parsed = Number(value);
  if (parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
    throw new Error(`${source} must be between 1 and ${MAX_TIMEOUT_MS} milliseconds, got ${value}`);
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
    throw new Error("--timeout-ms requires a value");
  }
  return value;
}

function parseArgs(/** @type {string[]} */ argv) {
  const options = { llm: false, llmFull: false, keepTemp: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }
    if (arg === "--llm") {
      options.llm = true;
      continue;
    }
    if (arg === "--llm-full") {
      options.llm = true;
      options.llmFull = true;
      continue;
    }
    if (arg === "--keep-temp") {
      options.keepTemp = true;
      continue;
    }
    if (arg === "--timeout-ms") {
      options.timeoutMs = parsePositiveInteger(requiredValue(argv, index + 1), "--timeout-ms");
      index += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      options.timeoutMs = parsePositiveInteger(arg.slice("--timeout-ms=".length), "--timeout-ms");
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

/**
 * @param {string} label
 * @param {string[]} args
 * @param {{ processes: import("./real-pi-processes.mjs").SmokeProcesses, input?: string | ((child: import("node:child_process").ChildProcess) => void) }} options
 */
function runPi(label, args, options) {
  return options.processes.run(label, "pi", args, options.input);
}

async function verifyBundledResources(
  /** @type {{ processes: import("./real-pi-processes.mjs").SmokeProcesses, input?: string | ((child: import("node:child_process").ChildProcess) => void), root: string }} */ options,
) {
  const marker = join(options.root, "resources.json");
  const observer = join(options.root, "observe-resources.mjs");
  writeFileSync(
    observer,
    `import { writeFileSync } from "node:fs"; export default function(pi) { pi.on("session_start", () => { writeFileSync(${JSON.stringify(marker)}, JSON.stringify(pi.getActiveTools())); }); }`,
  );
  const output = await runPi(
    "pi load bundled resources",
    ["--mode", "rpc", "--no-session", "--offline", "--approve", "-e", observer],
    { ...options, input: `${JSON.stringify({ id: "commands", type: "get_commands" })}\n` },
  );
  const commands = registeredCommands(commandResponse(output), output);
  assert.ok(commands.includes("agents"), `missing agents command:\n${output}`);
  assert.ok(
    !commands.includes("skill:pi-subagents"),
    "retired skill:pi-subagents is still exposed",
  );
  assert.ok(!commands.includes("skill:pi-intercom"), "retired skill:pi-intercom is still exposed");
  /** @type {unknown} */ const tools = JSON.parse(readFileSync(marker, "utf8"));
  assert.ok(isUnknownArray(tools));
  for (const name of ["delegate", "agent_runs", "intercom"]) {
    if (!tools.includes(name)) {
      throw new Error(`${name} must be eager on the single package entry`);
    }
  }
  for (const name of [
    "subagent",
    "load_subagent",
    "load_intercom",
    "contact_supervisor",
    "structured_output",
  ]) {
    if (tools.includes(name)) {
      throw new Error(`retired package tool is still exposed: ${name}`);
    }
  }
}

/**
 * @param {string} output
 * @returns {Record<string, unknown> | undefined}
 */
function commandResponse(output) {
  /** @type {Record<string, unknown> | undefined} */
  let response;
  for (const line of output.split(/\r?\n/)) {
    try {
      /** @type {unknown} */ const parsed = JSON.parse(line);
      if (isRecord(parsed) && parsed["type"] === "response" && parsed["id"] === "commands") {
        response = parsed;
      }
    } catch {
      // Ignore non-protocol stderr lines.
    }
  }
  return response;
}

function registeredCommands(
  /** @type {Record<string, unknown> | undefined} */ response,
  /** @type {string} */ output,
) {
  assert.ok(
    response?.["success"] === true &&
      isRecord(response["data"]) &&
      isUnknownArray(response["data"]["commands"]),
    `invalid get_commands response:\n${output}`,
  );
  return response["data"]["commands"].map((command) => {
    assert.ok(isRecord(command));
    return command["name"];
  });
}

function createProject(/** @type {string} */ root) {
  const projectRoot = join(root, "project");
  mkdirSync(projectRoot, { recursive: true });
  return projectRoot;
}

function cleanSmokeFiles(
  /** @type {string} */ root,
  /** @type {string} */ agentDir,
  /** @type {string} */ runtimeDir,
  /** @type {boolean} */ keepTemp,
  /** @type {boolean} */ failed,
) {
  const paths = [
    { path: runtimeDir, recursive: true },
    { path: join(agentDir, "auth.json"), recursive: false },
    { path: join(agentDir, "models.json"), recursive: false },
    ...(keepTemp ? [] : [{ path: root, recursive: true }]),
  ];
  /** @type {{ path: string, error: unknown }[]} */
  const errors = [];
  for (const { path, recursive } of paths) {
    try {
      rmSync(path, { recursive, force: true });
    } catch (error) {
      errors.push({ path, error });
    }
  }
  if (keepTemp) {
    console.log(`[real-pi-smoke] kept temp root ${root}`);
  }
  const [first] = errors;
  if (!failed && first !== undefined) {
    throw first.error instanceof Error ? first.error : new Error(String(first.error));
  }
  for (const { path, error } of errors) {
    console.error(
      `[real-pi-smoke] could not remove ${path}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    );
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[real-pi-smoke] ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    );
    usage();
    process.exit(2);
  }

  const repoRoot = resolve(process.cwd());
  const root = mkdtempSync(join(TEMP_PARENT, "ps-smoke-"));
  const agentDir = join(root, "pi-agent");
  const projectRoot = createProject(root);
  const env = isolatedSmokeEnv({
    home: join(root, "home"),
    agentDir,
    runtimeDir: join(root, "ic"),
    path: process.env["PATH"] ?? "",
  });
  const cancellation = new AbortController();
  const cancel = (/** @type {NodeJS.Signals} */ signal) => {
    process.exitCode = 1;
    cancellation.abort(new Error(`Cancelled by ${signal}`));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, cancel);
  }
  const smokeOptions = {
    cwd: projectRoot,
    env,
    timeoutMs: options.timeoutMs,
    root,
    signal: cancellation.signal,
  };
  const runOptions = { ...smokeOptions, processes: new SmokeProcesses(smokeOptions) };

  let failed = false;
  try {
    await runPi("pi install pi-subagents", ["install", repoRoot, "--approve"], runOptions);
    const list = await runPi("pi list", ["list", "--approve"], runOptions);
    if (!list.includes(repoRoot)) {
      throw new Error(`pi list did not include ${repoRoot}:\n${list}`);
    }
    await verifyBundledResources(runOptions);
    console.log(
      `[real-pi-smoke] active Pi ${(await runPi("pi version", ["--version"], runOptions)).trim()}`,
    );

    if (options.llm) {
      // SmokeProcesses retains this env object, so live prompts inherit provider auth in place.
      Object.assign(env, providerAuthEnv());
      await runLiveSmoke(options, runOptions, agentDir);
    }

    cancellation.signal.throwIfAborted();
    console.log(
      `[real-pi-smoke] installed the single pi-subagents package, loaded bundled intercom, and verified pi list in ${agentDir}`,
    );
    if (!options.llm) {
      console.log(
        "[real-pi-smoke] live model subagent prompts skipped; pass --llm to exercise launch receipts and completion notifications.",
      );
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await runOptions.processes.stop();
      cleanSmokeFiles(root, agentDir, env.PI_INTERCOM_RUNTIME_DIR, options.keepTemp, failed);
    } finally {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.off(signal, cancel);
      }
    }
  }
}

main().catch((/** @type {unknown} */ error) => {
  console.error(
    `[real-pi-smoke] ${error instanceof Error ? error.message : JSON.stringify(error)}`,
  );
  process.exitCode = 1;
});
