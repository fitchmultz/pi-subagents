import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, isRecord } from "../../src/shared/unknown.ts";
import { runRoamOrderScenario } from "./cell-roam-checks.ts";
import {
  assertArray,
  assertFunction,
  assertRecord,
  assertString,
  callAsyncMethod,
  type CellCheckResult,
  type CellId,
  type CellReport,
  type DynamicFn,
  importDynamicModule,
  runCheck,
  runCommandSync,
  writeReportFile,
} from "./common.ts";
import { resolvePackageDir, resolveRoamPluginDir, verifyPackageGraph } from "./hosts.ts";
import { checkRoamAdapters } from "./roam-adapter-checks.ts";
import { checkIntercomWords } from "./roam-card-checks.ts";
import { checkRoamSettingsStore } from "./roam-settings-check.ts";

export interface RoamHost {
  readonly backgroundContext: unknown;
  readonly testServer: DynamicFn;
  readonly testHarness: DynamicFn;
  readonly builtInPlugin: DynamicFn;
  readonly testModelProvider: string;
  readonly fauxAssistantMessage: DynamicFn;
  readonly fauxText: DynamicFn;
  readonly fauxToolCall: DynamicFn;
  readonly rootConversationKey: string;
}

async function loadRoamHost(
  cell: CellId,
  roamRoot: string,
  expectedAncestor: string,
  targetRoot: string,
): Promise<{
  readonly host: RoamHost;
  readonly roamPluginDir: string;
  readonly graph: Record<string, string>;
}> {
  const anchor = join(roamRoot, "package.json");
  const graph = verifyPackageGraph(
    anchor,
    expectedAncestor,
    [
      "@earendil-works/pi-roam",
      "@earendil-works/chord",
      "@earendil-works/pi-durable",
      "@earendil-works/pi-env",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-schema",
    ],
    "1.12.0",
    cell === 6 ? expectedAncestor : undefined,
  );
  const roamPluginDir = resolveRoamPluginDir(targetRoot);
  const manifestRaw: unknown = JSON.parse(readFileSync(join(roamPluginDir, "plugin.json"), "utf8"));
  const manifest = assertRecord(manifestRaw, `${roamPluginDir}/plugin.json`);
  assert.equal(
    manifest["name"],
    "fitchmultz.subagents",
    `Expected roam plugin name "fitchmultz.subagents", got ${String(manifest["name"])}`,
  );
  graph["fitchmultz.subagents"] = roamPluginDir;

  const [v1, worker, testing] = await Promise.all([
    importDynamicModule(join(roamRoot, "dist/src/api/v1/index.js")),
    importDynamicModule(join(roamRoot, "dist/src/api/v1/worker.js")),
    importDynamicModule(join(roamRoot, "dist/src/api/v1/testing.js")),
  ]);

  return {
    roamPluginDir,
    graph,
    host: {
      backgroundContext: v1["BACKGROUND_CONTEXT"],
      rootConversationKey: String(testing["ROOT_CONVERSATION"]),
      testServer: assertFunction(testing["testServer"], "testing.testServer"),
      testHarness: assertFunction(testing["testHarness"], "testing.testHarness"),
      builtInPlugin: assertFunction(testing["builtInPlugin"], "testing.builtInPlugin"),
      testModelProvider: assertString(
        testing["TEST_MODEL_PROVIDER"],
        "testing.TEST_MODEL_PROVIDER",
      ),
      fauxAssistantMessage: assertFunction(
        worker["fauxAssistantMessage"],
        "worker.fauxAssistantMessage",
      ),
      fauxText: assertFunction(worker["fauxText"], "worker.fauxText"),
      fauxToolCall: assertFunction(worker["fauxToolCall"], "worker.fauxToolCall"),
    },
  };
}

async function buildFacets(roamRoot: string, targetRoot: string, context: unknown) {
  const modules = join(roamRoot, "dist/src");
  const { KINDS } = await importDynamicModule(join(modules, "app.js"));
  const { PLUGIN_API } = await importDynamicModule(join(modules, "install.js"));
  const { HOST_EXPORTS } = await importDynamicModule(
    join(modules, "api/v1/testing/host-exports.js"),
  );
  const discovery = await importDynamicModule(join(modules, "repository-discovery.js"));
  const chordRoot = resolvePackageDir("@earendil-works/chord", join(roamRoot, "package.json"));
  const chord = await importDynamicModule(join(chordRoot, "dist/node/plugins/index.js"));
  const kinds = assertRecord(KINDS, "Roam facet kinds");
  const found = assertRecord(
    await callAsyncMethod(
      discovery,
      "discoverOneRepository",
      targetRoot,
      Object.keys(kinds),
      context,
    ),
    "Chord discovery",
  );
  assert.deepEqual(found["problems"], []);
  const plugins = assertArray(found["plugins"], "discovered plugins");
  const plugin = plugins.find(
    (item) => isRecord(item) && item["dir"] === resolveRoamPluginDir(targetRoot),
  );
  assert.ok(plugin !== undefined, "Chord must discover the packed roam plugin");
  for (const kind of ["server", "worker", "web"]) {
    const options = {
      ...assertRecord(kinds[kind], kind),
      plugins,
      api: PLUGIN_API,
      hostExports: HOST_EXPORTS,
    };
    const built = assertRecord(
      await callAsyncMethod(chord, "buildFacet", plugin, kind, options, context),
      kind,
    );
    assert.equal(built["kind"], "script", `${kind} facet: ${JSON.stringify(built["errors"])}`);
    assert.equal(built["facet"], kind);
  }
  return "Chord built server, worker, and web";
}

const EXPECTED_ROAM_PLUGIN_CHECK_WARNINGS: ReadonlySet<string> = new Set([
  "warning package.json: devDependencies has no @earendil-works/pi-roam: its types and tests come from it",
  "warning roam/package.json: devDependencies has no @earendil-works/pi-roam: its types and tests come from it",
  "warning tsconfig.json: missing: extend \"@earendil-works/pi-roam/tsconfig.plugin.json\": Pi Roam's compiler options, which other plugins' contracts are checked with",
  "warning roam/tsconfig.json: missing: extend \"@earendil-works/pi-roam/tsconfig.plugin.json\": Pi Roam's compiler options, which other plugins' contracts are checked with",
]);

function checkPluginCli(
  checks: CellCheckResult[],
  roamCli: string,
  roamPluginDir: string,
): Promise<void> {
  return runCheck(
    checks,
    "roam: pi-roam plugin check zero errors & expected warnings only",
    async () => {
      const isJs = roamCli.endsWith(".js") || roamCli.endsWith(".mjs");
      const cmd = isJs ? process.execPath : roamCli;
      const args = isJs
        ? [roamCli, "plugin", "check", roamPluginDir]
        : ["plugin", "check", roamPluginDir];
      const res = runCommandSync(cmd, args, {
        cwd: roamPluginDir,
        env: process.env,
        timeoutMs: 60_000,
      });
      assert.equal(
        res.status,
        0,
        `pi-roam plugin check failed (exit ${String(res.status)}):\n${res.stdout}\n${res.stderr}`,
      );
      const stdoutLines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const stderrLines = res.stderr
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const allLines = [...stdoutLines, ...stderrLines];
      const errorLines = allLines.filter((line) => /\berror\b/i.test(line));
      assert.deepEqual(
        errorLines,
        [],
        `pi-roam plugin check emitted error findings:\n${res.stdout}\n${res.stderr}`,
      );
      const isNoFindings =
        stderrLines.length === 0 &&
        stdoutLines.length === 1 &&
        /(?:^|:\s*)no findings$/i.test(stdoutLines[0] ?? "");
      if (!isNoFindings) {
        const unexpectedLines = allLines.filter(
          (line) => !EXPECTED_ROAM_PLUGIN_CHECK_WARNINGS.has(line),
        );
        assert.deepEqual(
          unexpectedLines,
          [],
          `pi-roam plugin check emitted unexpected findings:\n${unexpectedLines.join("\n")}\nFull stdout:\n${res.stdout}\nFull stderr:\n${res.stderr}`,
        );
      }
      return isNoFindings
        ? "no findings"
        : `${allLines.length} expected architectural warnings, 0 errors`;
    },
  );
}

async function main(): Promise<void> {
  const cellNum = Number(process.env["COMPAT_CELL"]);
  assert.ok(
    cellNum === 5 || cellNum === 6,
    `Expected COMPAT_CELL=5 or 6, got ${String(process.env["COMPAT_CELL"])}`,
  );
  const cell: CellId = cellNum;
  const label = cell === 5 ? "Official Roam 1.12.0" : "Fitch Roam 1.12.0";
  const targetRoot = assertString(process.env["COMPAT_TARGET_ROOT"], "COMPAT_TARGET_ROOT");
  const roamRoot = assertString(process.env["COMPAT_ROAM_ROOT"], "COMPAT_ROAM_ROOT");
  const roamCli = assertString(process.env["COMPAT_ROAM_CLI"], "COMPAT_ROAM_CLI");
  const expectedAncestor = assertString(
    process.env["COMPAT_EXPECTED_ANCESTOR"],
    "COMPAT_EXPECTED_ANCESTOR",
  );
  const reportFile = process.env["COMPAT_REPORT_FILE"];

  const startedAt = Date.now();
  const checks: CellCheckResult[] = [];
  let graph: Record<string, string> = {};

  globalThis.fetch = async () => {
    throw new Error(`Cell ${cell} forbids all network requests`);
  };

  try {
    let loaded: Awaited<ReturnType<typeof loadRoamHost>> | undefined;
    await runCheck(checks, "graph: verify Roam, Chord, Durable, Env & target roam/", async () => {
      loaded = await loadRoamHost(cell, roamRoot, expectedAncestor, targetRoot);
      graph = loaded.graph;
      return graph["@earendil-works/pi-roam"];
    });
    assert.ok(loaded !== undefined);
    const {
      host: { backgroundContext },
      roamPluginDir,
    } = loaded;

    await checkPluginCli(checks, roamCli, targetRoot);
    await runCheck(checks, "roam: Intercom transcript wording", () =>
      checkIntercomWords(roamRoot, roamPluginDir),
    );
    await runCheck(checks, "roam: Chord discovers and builds server, worker, and web", () =>
      buildFacets(roamRoot, targetRoot, backgroundContext),
    );
    await runRoamOrderScenario({
      host: loaded.host,
      roamPluginDir: targetRoot,
      orderLabel: "built-ins first",
      pluginFirst: false,
      checks,
    });
    await runRoamOrderScenario({
      host: loaded.host,
      roamPluginDir: targetRoot,
      orderLabel: "fitchmultz.subagents first",
      pluginFirst: true,
      checks,
    });
    const { host } = loaded;
    await runCheck(checks, "roam: host placement and live bridge adapters", () =>
      checkRoamAdapters(host, roamRoot, targetRoot, cell),
    );
    await runCheck(checks, "roam: native tool switch lifecycle and policy lock", () =>
      checkRoamSettingsStore(host, roamRoot, targetRoot),
    );

    const report: CellReport = {
      cell,
      label,
      passed: true,
      durationMs: Date.now() - startedAt,
      graph,
      checks,
    };
    writeReportFile(reportFile, report);
  } catch (error) {
    const report: CellReport = {
      cell,
      label,
      passed: false,
      durationMs: Date.now() - startedAt,
      graph,
      checks,
      error: error instanceof Error ? (error.stack ?? error.message) : errorMessage(error),
    };
    writeReportFile(reportFile, report);
    console.error(`[cell-${cell}] FAILED: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

await main();
