#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { errorMessage, isRecord } from "../src/shared/unknown.ts";
import {
  cleanHostEnv,
  createShortTempDir,
  DEFAULT_HOSTS_DIR,
  installSupervisorSignalHandlers,
  parseCellsArg,
  prepareTarget,
  removeTempDir,
  resolveFitchBaseHost,
  resolveFitchDurableHost,
  resolveFitchRoamHost,
  resolveOfficialBaseHost,
  resolveOfficialDurableHost,
  resolveOfficialRoamHost,
  runNodeChild,
} from "./compat-matrix/common.ts";

const REPO_ROOT = realpathSync(fileURLToPath(new URL("../", import.meta.url)));

function usage() {
  console.log(
    `Usage: node scripts/verify-6cell-matrix.mjs [options]

Verify @fitchmultz/pi-subagents across all 6 real host/companion cells:
  1  Official Pi 1.12.0 (base)
  2  Fitch Pi 1.12.0 (base)
  3  Official Durable 1.12.0
  4  Fitch Durable 1.12.0
  5  Official Roam 1.12.0
  6  Fitch Roam 1.12.0

Options:
  --cells <list>      Comma-separated cell numbers 1-6 (default: 1,2,3,4,5,6)
  --target <path>     Checkout directory, unpacked tarball dir, or .tgz file (default: .)
  --pack              Pack --target via npm pack and install runtime-only before testing
  --hosts-dir <path>  Provisioned hosts directory (default: ${DEFAULT_HOSTS_DIR})
  --fork-dir <path>   Explicit Fitch Pi coding-agent build path for Cell 2
  --json              Emit machine-readable JSON summary to stdout
  --keep-temp         Preserve temporary fixture directories for debugging
  -h, --help          Show this help

Exit codes:
  0  All selected cells passed
  1  One or more selected cells failed
  2  Invalid CLI arguments`,
  );
}

class CliError extends Error {}

/** @param {string[]} argv */
function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        cells: { type: "string" },
        target: { type: "string" },
        pack: { type: "boolean", default: false },
        "hosts-dir": { type: "string" },
        "fork-dir": { type: "string" },
        json: { type: "boolean", default: false },
        "keep-temp": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new CliError(errorMessage(error), { cause: error });
  }
}

/**
 * @param {import("./compat-matrix/common.ts").CellId} cell
 * @param {{ targetRoot: string, hostsDir: string, forkDir: string | undefined, reportFile: string, keepTemp: boolean }} cfg
 */
function buildCellInvocation(cell, cfg) {
  const baseEnv = {
    ...cleanHostEnv(),
    COMPAT_CELL: String(cell),
    COMPAT_TARGET_ROOT: cfg.targetRoot,
    COMPAT_REPO_ROOT: REPO_ROOT,
    COMPAT_REPORT_FILE: cfg.reportFile,
    ...(cfg.keepTemp ? { COMPAT_KEEP_TEMP: "1" } : {}),
  };

  if (cell === 1) {
    const official = resolveOfficialBaseHost(REPO_ROOT);
    return {
      label: "Official Pi 1.12.0 (base)",
      args: [join(REPO_ROOT, "scripts/compat-matrix/cell-coding-agent.ts")],
      env: {
        ...baseEnv,
        COMPAT_HOST_ROOT: official.baseRoot,
        PI_PACKAGE_DIR: official.baseRoot,
      },
    };
  }
  if (cell === 2) {
    const fitch = resolveFitchBaseHost(cfg.hostsDir, cfg.forkDir);
    const forkHook = pathToFileURL(join(REPO_ROOT, "scripts/fork-host-hook.mjs")).href;
    return {
      label: "Fitch Pi 1.12.0 (base)",
      args: [join(REPO_ROOT, "scripts/compat-matrix/cell-coding-agent.ts")],
      env: {
        ...baseEnv,
        COMPAT_HOST_ROOT: fitch.baseRoot,
        PI_PACKAGE_DIR: fitch.baseRoot,
        PI_FORK_DIR: fitch.baseRoot,
        NODE_OPTIONS: `--import=${forkHook}`,
      },
    };
  }
  if (cell === 3) {
    const durable = resolveOfficialDurableHost(cfg.hostsDir);
    return {
      label: "Official Durable 1.12.0",
      args: [join(REPO_ROOT, "scripts/compat-matrix/cell-durable.ts")],
      env: {
        ...baseEnv,
        COMPAT_DURABLE_ROOT: durable.durableRoot,
        COMPAT_EXPECTED_ANCESTOR: durable.expectedAncestor,
      },
    };
  }
  if (cell === 4) {
    const durable = resolveFitchDurableHost(cfg.hostsDir);
    return {
      label: "Fitch Durable 1.12.0",
      args: [join(REPO_ROOT, "scripts/compat-matrix/cell-durable.ts")],
      env: {
        ...baseEnv,
        COMPAT_DURABLE_ROOT: durable.durableRoot,
        COMPAT_EXPECTED_ANCESTOR: durable.expectedAncestor,
      },
    };
  }
  const roam =
    cell === 5 ? resolveOfficialRoamHost(cfg.hostsDir) : resolveFitchRoamHost(cfg.hostsDir);
  const registerHook = pathToFileURL(
    join(roam.roamRoot, "dist/src/api/v1/testing-register.js"),
  ).href;
  return {
    label: cell === 5 ? "Official Roam 1.12.0" : "Fitch Roam 1.12.0",
    args: [`--import=${registerHook}`, join(REPO_ROOT, "scripts/compat-matrix/cell-roam.ts")],
    env: {
      ...baseEnv,
      COMPAT_ROAM_ROOT: roam.roamRoot,
      COMPAT_ROAM_CLI: roam.roamCli,
      COMPAT_EXPECTED_ANCESTOR: roam.expectedAncestor,
    },
  };
}

/**
 * @param {{ status: number | null, signal: NodeJS.Signals | null, timedOut: boolean, stdout: string, stderr: string }} childResult
 */
function describeChildResult(childResult) {
  if (childResult.timedOut) {
    return `timed out (signal ${String(childResult.signal)})`;
  }
  if (childResult.signal !== null) {
    return `was terminated by signal ${childResult.signal}`;
  }
  return `exited with status ${String(childResult.status)}`;
}

/**
 * @param {import("./compat-matrix/common.ts").CellId} cell
 * @param {string} label
 * @param {string} reportFile
 * @param {number} durationMs
 * @param {{ status: number | null, signal: NodeJS.Signals | null, timedOut: boolean, stdout: string, stderr: string }} childResult
 * @returns {{ report: Record<string, unknown>, writtenByCell: boolean }}
 */
function readCellReport(cell, label, reportFile, durationMs, childResult) {
  const diagnostics = [
    `Cell ${cell} ${describeChildResult(childResult)}`,
    childResult.stdout,
    childResult.stderr,
  ];
  if (existsSync(reportFile)) {
    try {
      /** @type {unknown} */
      const parsed = JSON.parse(readFileSync(reportFile, "utf8"));
      if (isRecord(parsed) && typeof parsed["passed"] === "boolean") {
        return { report: parsed, writtenByCell: true };
      }
    } catch (error) {
      diagnostics.push(`Could not read cell report ${reportFile}: ${errorMessage(error)}`);
    }
  }
  return {
    report: {
      cell,
      label,
      passed: false,
      durationMs,
      graph: {},
      checks: [],
      error: diagnostics
        .filter((line) => line !== "")
        .join("\n")
        .trim(),
    },
    writtenByCell: false,
  };
}

/**
 * @param {Record<string, unknown>} report
 */
function printHumanReport(report) {
  const icon = report["passed"] === true ? "PASS" : "FAIL";
  const duration = typeof report["durationMs"] === "number" ? `${report["durationMs"]}ms` : "";
  console.log(`[${icon}] Cell ${String(report["cell"])}: ${String(report["label"])} (${duration})`);
  if (Array.isArray(report["checks"])) {
    for (const check of report["checks"]) {
      if (!isRecord(check)) {
        continue;
      }
      const mark = check["passed"] === true ? "  ok  " : "  FAIL";
      const detail =
        typeof check["detail"] === "string" ? ` — ${check["detail"].split("\n")[0] ?? ""}` : "";
      console.log(`${mark} ${String(check["name"])} (${String(check["durationMs"])}ms)${detail}`);
    }
  }
  if (report["passed"] !== true && typeof report["error"] === "string") {
    console.error(`  error: ${report["error"]}`);
  }
}

let emittedJson = false;

/** @param {{ cells?: string | undefined }} values */
function selectCells(values) {
  try {
    return parseCellsArg(values.cells);
  } catch (error) {
    throw new CliError(errorMessage(error), { cause: error });
  }
}

/**
 * @param {import("./compat-matrix/common.ts").CellId} cell
 * @param {Record<string, unknown>} report
 * @param {{ status: number | null, signal: NodeJS.Signals | null, timedOut: boolean, stdout: string, stderr: string }} childRes
 * @param {boolean} writtenByCell
 */
function applyChildOutcome(cell, report, childRes, writtenByCell) {
  if (writtenByCell && (childRes.timedOut || childRes.signal !== null)) {
    const diagnostic = `Cell ${cell} ${describeChildResult(childRes)}`;
    if (report["passed"] === true) {
      report["passed"] = false;
      report["error"] = `${diagnostic} despite passed report`;
    } else if (typeof report["error"] === "string" && report["error"] !== "") {
      report["error"] = `${report["error"]}\n${diagnostic}`;
    } else {
      report["error"] = diagnostic;
    }
  } else if (childRes.status !== 0 && report["passed"] === true) {
    report["passed"] = false;
    report["error"] =
      `Cell ${cell} exited with status ${String(childRes.status)} despite passed report`;
  }
}

/**
 * @param {import("./compat-matrix/common.ts").CellId} cell
 * @param {ReturnType<typeof buildCellInvocation>} invocation
 * @param {string} reportsDir
 * @param {Set<string>} retainedCellDirs
 */
async function runCellProcess(cell, invocation, reportsDir, retainedCellDirs) {
  const cellDir = join(reportsDir, String(cell));
  mkdirSync(cellDir);
  const result = await runNodeChild(invocation.args, {
    cwd: REPO_ROOT,
    env: { ...invocation.env, TMPDIR: cellDir, TEMP: cellDir, TMP: cellDir },
    timeoutMs: 240_000,
    killGraceMs: cell <= 2 ? 12_000 : undefined,
    inheritStderr: false,
  });
  if ((result.timedOut || result.signal !== null) && result.status !== 0) {
    retainedCellDirs.add(cellDir);
    console.error(`[verify-6cell-matrix] kept interrupted cell ${cell} directory ${cellDir}`);
  }
  return result;
}

/** @param {string | undefined} reportsDir @param {ReadonlySet<string>} retainedCellDirs */
function removeReports(reportsDir, retainedCellDirs) {
  if (reportsDir === undefined || retainedCellDirs.size === 0) {
    removeTempDir(reportsDir);
    return;
  }
  for (const entry of readdirSync(reportsDir)) {
    const path = join(reportsDir, entry);
    if (!retainedCellDirs.has(path)) {
      removeTempDir(path);
    }
  }
}

/**
 * @param {string | undefined} reportsDir
 * @param {string | undefined} cleanupDir
 * @param {boolean | undefined} keepTemp
 * @param {boolean | undefined} jsonOutput
 * @param {ReadonlySet<string>} retainedCellDirs
 */
function cleanupMatrixFixtures(reportsDir, cleanupDir, keepTemp, jsonOutput, retainedCellDirs) {
  if (keepTemp === true) {
    const kept = [
      ...(reportsDir === undefined
        ? []
        : [`[verify-6cell-matrix] kept reports directory ${reportsDir}`]),
      ...(cleanupDir === undefined
        ? []
        : [`[verify-6cell-matrix] kept target directory ${cleanupDir}`]),
    ];
    for (const line of kept) {
      if (jsonOutput === true) {
        console.error(line);
      } else {
        console.log(line);
      }
    }
    return;
  }
  try {
    removeReports(reportsDir, retainedCellDirs);
  } finally {
    removeTempDir(cleanupDir);
  }
}

async function main() {
  const { values } = parseCli(process.argv.slice(2));
  if (values.help) {
    usage();
    process.exit(0);
  }
  const cells = selectCells(values);
  const targetInput = values.target ?? REPO_ROOT;
  const hostsDir = resolve(values["hosts-dir"] ?? DEFAULT_HOSTS_DIR);
  const keepTemp = values["keep-temp"];
  const jsonOutput = values.json;

  /** @type {string | undefined} */
  let reportsDir;
  /** @type {string | undefined} */
  let cleanupDir;
  let cleanedUp = false;
  /** @type {Set<string>} */
  const retainedCellDirs = new Set();
  const cleanupFixtures = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    cleanupMatrixFixtures(reportsDir, cleanupDir, keepTemp, jsonOutput, retainedCellDirs);
  };
  /** @type {Record<string, unknown>[]} */
  const results = [];
  const signals = installSupervisorSignalHandlers();

  try {
    const prepared = await prepareTarget(
      targetInput,
      values.pack,
      REPO_ROOT,
      (stageDir) => {
        cleanupDir = stageDir;
      },
      signals.signal,
    );
    cleanupDir = prepared.cleanupDir;
    // Cell fixtures and their Unix sockets stay under the supervisor's short cleanup root.
    reportsDir = createShortTempDir("m");
    if (!jsonOutput) {
      console.log(
        `6-Cell Compatibility Matrix — target ${prepared.packageRoot} (v${prepared.version}, ${prepared.packed ? "packed" : "checkout"})`,
      );
      console.log(`Selected cells: ${cells.join(", ")}`);
    }
    for (const cell of cells) {
      if (signals.signal() !== undefined) {
        break;
      }
      const reportFile = join(reportsDir, `cell-${cell}.json`);
      const startedAt = Date.now();
      let invocation;
      try {
        invocation = buildCellInvocation(cell, {
          targetRoot: prepared.packageRoot,
          hostsDir,
          forkDir: values["fork-dir"],
          reportFile,
          keepTemp,
        });
      } catch (error) {
        const failed = {
          cell,
          label: `Cell ${cell}`,
          passed: false,
          durationMs: Date.now() - startedAt,
          graph: {},
          checks: [],
          error: errorMessage(error),
        };
        results.push(failed);
        if (!jsonOutput) {
          printHumanReport(failed);
        }
        continue;
      }
      const childRes = await runCellProcess(cell, invocation, reportsDir, retainedCellDirs);
      if (signals.signal() !== undefined) {
        break;
      }
      const { report, writtenByCell } = readCellReport(
        cell,
        invocation.label,
        reportFile,
        Date.now() - startedAt,
        childRes,
      );
      applyChildOutcome(cell, report, childRes, writtenByCell);
      results.push(report);
      if (!jsonOutput) {
        printHumanReport(report);
      }
    }
    if (signals.signal() !== undefined) {
      return;
    }

    cleanupFixtures();

    const allPassed = results.every((r) => r["passed"] === true);
    if (jsonOutput) {
      emittedJson = true;
      console.log(
        JSON.stringify(
          {
            target: prepared.packageRoot,
            version: prepared.version,
            packed: prepared.packed,
            passed: allPassed,
            cells: results,
          },
          null,
          2,
        ),
      );
    } else {
      const passedCount = results.filter((r) => r["passed"] === true).length;
      console.log(`\nSummary: ${passedCount}/${results.length} cells passed.`);
    }
    if (!allPassed) {
      process.exitCode = 1;
    }
  } finally {
    try {
      cleanupFixtures();
    } finally {
      signals.dispose();
      signals.exitIfSignaled();
    }
  }
}

main().catch((/** @type {unknown} */ error) => {
  if (process.argv.includes("--json") && !emittedJson) {
    emittedJson = true;
    console.log(JSON.stringify({ passed: false, cells: [], error: errorMessage(error) }, null, 2));
  } else {
    console.error(`[verify-6cell-matrix] ${errorMessage(error)}`);
  }
  process.exitCode = error instanceof CliError ? 2 : 1;
});
