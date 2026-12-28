import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { errorMessage, isRecord } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertBoolean,
  assertFunction,
  assertNumber,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  type CellId,
  type CellReport,
  importDynamicModule,
  pollUntil,
  resolvePackageDir,
  resolveRoamPluginDir,
  runCheck,
  runCommandSync,
  verifyPackageGraph,
  writeReportFile,
} from "./common.ts";
import {
  type RoamOverseerHost,
  runRoamOverseerCheckpointRestartCheck,
} from "./roam-overseer-check.ts";
import { allConversationEntries, findToolResults } from "./durable-helpers.ts";

const TOOL_DELEGATE = "fitchmultz__subagents__tools__delegate";
const TOOL_RUNS = "fitchmultz__subagents__tools__agent_runs";
const TOOL_INTERCOM = "fitchmultz__subagents__tools__intercom";

interface RoamHost extends RoamOverseerHost {
  readonly rootConversationKey: string;
}

function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function latestUserText(requestContext: Record<string, unknown>): string {
  const msgs = assertArray(requestContext.messages, "requestContext.messages");
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg.role === "user") {
      return messageText(msg);
    }
  }
  return "";
}

function lastNonSystemMessage(
  requestContext: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const msgs = assertArray(requestContext.messages, "requestContext.messages");
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (isRecord(msg) && msg.role !== "system") {
      return msg;
    }
  }
  return undefined;
}

function requestToolNames(requestContext: Record<string, unknown>): readonly string[] {
  const direct = requestContext.tools;
  if (Array.isArray(direct)) {
    return direct.flatMap((t) => (isRecord(t) && typeof t.name === "string" ? [t.name] : []));
  }
  const messages = requestContext.messages;
  if (!Array.isArray(messages)) {
    return [];
  }
  const names = new Set<string>();
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "system") {
      continue;
    }
    if (Array.isArray(msg.toolsAdded)) {
      for (const tool of msg.toolsAdded) {
        if (isRecord(tool) && typeof tool.name === "string") {
          names.add(tool.name);
        }
      }
    }
    if (Array.isArray(msg.toolsRemoved)) {
      for (const name of msg.toolsRemoved) {
        if (typeof name === "string") {
          names.delete(name);
        }
      }
    }
  }
  return [...names];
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
    manifest.name,
    "fitchmultz.subagents",
    `Expected roam plugin name "fitchmultz.subagents", got ${String(manifest.name)}`,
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
      backgroundContext: v1.BACKGROUND_CONTEXT,
      rootConversationKey: String(testing.ROOT_CONVERSATION),
      testServer: assertFunction(testing.testServer, "testing.testServer"),
      testHarness: assertFunction(testing.testHarness, "testing.testHarness"),
      builtInPlugin: assertFunction(testing.builtInPlugin, "testing.builtInPlugin"),
      testModelProvider: assertString(testing.TEST_MODEL_PROVIDER, "testing.TEST_MODEL_PROVIDER"),
      fauxAssistantMessage: assertFunction(
        worker.fauxAssistantMessage,
        "worker.fauxAssistantMessage",
      ),
      fauxText: assertFunction(worker.fauxText, "worker.fauxText"),
      fauxToolCall: assertFunction(worker.fauxToolCall, "worker.fauxToolCall"),
    },
  };
}

async function checkIntercomWords(roamRoot: string, plugin: string) {
  // Like Chord, resolve the packed plugin's peer imports against this cell's host.
  const parentURL = pathToFileURL(join(roamRoot, "package.json")).href;
  const hooks = registerHooks({
    resolve: (name, context, next) =>
      next(name, name.startsWith("@earendil-works/pi-roam/") ? { ...context, parentURL } : context),
  });
  try {
    const cards = await importDynamicModule(join(plugin, "card-words.ts"));
    const { messages } = await importDynamicModule(join(plugin, "messages.ts"));
    const render = (value: unknown) => callMethod(messages, "render", value);
    const line = (action: string, result: object, external = false) => {
      const value =
        action === "send"
          ? { action, to: "Editor", message: "Hi", external }
          : { action, to: "Not a recipient" };
      const call = {
        name: TOOL_INTERCOM,
        args: { kind: "object", value },
        status: "done",
        ...(external ? { details: { action, ...result } } : { subject: { action, ...result } }),
      };
      const label = assertRecord(callMethod(cards, "words", call), "Intercom label");
      return [label.object, render(label.verb), render(callMethod(cards, "description", call))];
    };
    for (const [action, subject, verb, description] of [
      ["list", { count: 2 }, "Listed peers", "2 peers"],
      ["status", { status: "connected" }, "Checked connection", "Connected"],
      ["claim", { status: "cleared" }, "Cleared activity", "Activity cleared"],
    ] as const) {
      assert.deepEqual(line(action, subject), [undefined, verb, description]);
    }
    const queued = line("send", { status: "queued", targetLabel: "Editor" });
    assert.deepEqual(queued, ["Editor", "Queued message for Editor", "Editor · Message queued"]);
    const uncertain = line("send", { status: "uncertain", targetLabel: "Editor" }, true);
    assert.equal(uncertain[2], "Editor · Delivery uncertain");
    return "list, status, claim, queued send, and uncertain delivery";
  } finally {
    hooks.deregister();
  }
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
  assert.deepEqual(found.problems, []);
  const plugins = assertArray(found.plugins, "discovered plugins");
  const plugin = plugins.find(
    (item) => isRecord(item) && item.dir === resolveRoamPluginDir(targetRoot),
  );
  assert.ok(plugin !== undefined, "Chord must discover the packed roam plugin");
  for (const kind of ["worker", "web"]) {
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
    assert.equal(built.kind, "script", `${kind} facet: ${JSON.stringify(built.errors)}`);
    assert.equal(built.facet, kind);
  }
  return "Chord built worker and web";
}

function makeCall(
  host: RoamHost,
  name: string,
  args: Record<string, unknown>,
  id?: string,
): unknown {
  const call =
    id === undefined ? host.fauxToolCall(name, args) : host.fauxToolCall(name, args, { id });
  return host.fauxAssistantMessage([call], { stopReason: "toolUse" });
}

function makeText(host: RoamHost, text: string): unknown {
  return host.fauxAssistantMessage([host.fauxText(text)]);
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

interface RoamScenarioState {
  mainToolsObserved: readonly string[];
  childToolsObserved: readonly string[];
  childTriedMainTool: boolean;
  childReadInheritedMarker: boolean;
  parentCompletionCount: number;
  inFlightCompletionCount: number;
  inFlightChildStarted: boolean;
  inFlightStartedResolver: (() => void) | undefined;
  inFlightRunId: number;
  readonly markerFilename: string;
  readonly markerToken: string;
}

function routeRoamChildRequest(
  host: RoamHost,
  state: RoamScenarioState,
  afterRestart: boolean,
  info: {
    readonly userText: string;
    readonly last: Record<string, unknown> | undefined;
    readonly tools: readonly string[];
    readonly callOptions: unknown;
  },
): unknown {
  if (info.userText.includes("ROAM_CHILD_SCOPE_AND_LOC_PROBE")) {
    if (info.last?.role === "toolResult") {
      if (info.last.toolName === TOOL_DELEGATE) {
        const failedMainOnly = info.last.isError === true;
        if (!failedMainOnly) {
          return makeText(host, "CHILD_SCOPE_LEAKED_BAD");
        }
        return makeCall(host, "read", { path: state.markerFilename }, "child-read-inherited-loc");
      }
      if (info.last.toolName === "read") {
        const sawMarker =
          info.last.isError !== true && messageText(info.last).includes(state.markerToken);
        state.childReadInheritedMarker = sawMarker;
        return makeText(
          host,
          sawMarker
            ? `CHILD_SCOPE_AND_LOC_OK:${state.markerToken}`
            : `CHILD_READ_MARKER_FAILED:${messageText(info.last)}`,
        );
      }
    }
    state.childToolsObserved = info.tools;
    state.childTriedMainTool = true;
    return makeCall(
      host,
      TOOL_DELEGATE,
      { task: "NESTED_UNAUTHORIZED", name: "illegal-grandchild" },
      "child-illegal-delegate",
    );
  }
  if (info.userText.includes("ROAM_INFLIGHT_ACROSS_RESTART")) {
    if (!afterRestart) {
      state.inFlightChildStarted = true;
      state.inFlightStartedResolver?.();
      const signal = isRecord(info.callOptions) ? info.callOptions.signal : undefined;
      return new Promise((_resolve, reject) => {
        if (signal instanceof AbortSignal) {
          signal.addEventListener("abort", () => reject(new Error("RESTART_INTERRUPTED")), {
            once: true,
          });
        }
      });
    }
    return makeText(host, "INFLIGHT_CHILD_RESUMED_AFTER_RESTART");
  }
  return undefined;
}

function buildRoamResponder(
  host: RoamHost,
  state: RoamScenarioState,
  afterRestart: boolean,
): (requestContext: unknown, callOptions: unknown) => unknown {
  return (requestContext: unknown, callOptions: unknown): unknown => {
    const ctx = assertRecord(requestContext, "roam faux requestContext");
    const tools = requestToolNames(ctx);
    const last = lastNonSystemMessage(ctx);
    const userText = latestUserText(ctx);

    const childReply = routeRoamChildRequest(host, state, afterRestart, {
      userText,
      last,
      tools,
      callOptions,
    });
    if (childReply !== undefined) {
      return childReply;
    }
    if (last?.role === "toolResult") {
      return makeText(host, "MAIN_TOOL_ACK");
    }
    if (userText.includes(`CHILD_SCOPE_AND_LOC_OK:${state.markerToken}`)) {
      state.parentCompletionCount += 1;
      return makeText(host, "MAIN_GOT_CHILD_REPORT");
    }
    if (userText.includes("INFLIGHT_CHILD_RESUMED_AFTER_RESTART")) {
      state.inFlightCompletionCount += 1;
      return makeText(host, "MAIN_GOT_INFLIGHT_REPORT");
    }
    if (userText.includes("ROAM_PROBE_MAIN_AND_DELEGATE")) {
      state.mainToolsObserved = tools;
      return makeCall(
        host,
        TOOL_DELEGATE,
        { task: "ROAM_CHILD_SCOPE_AND_LOC_PROBE", name: "roam-child-1" },
        "roam-del-1",
      );
    }
    if (userText.includes("ROAM_START_INFLIGHT_CHILD")) {
      return makeCall(
        host,
        TOOL_DELEGATE,
        { task: "ROAM_INFLIGHT_ACROSS_RESTART", name: "roam-inflight-child" },
        "roam-del-inflight",
      );
    }
    if (userText.includes("ROAM_INSPECT_INFLIGHT_BEFORE_RESTART")) {
      return makeCall(
        host,
        TOOL_RUNS,
        { action: "inspect", runId: state.inFlightRunId },
        "roam-inspect-inflight",
      );
    }
    if (userText.includes("ROAM_REJECT_BAD_CWD")) {
      return makeCall(
        host,
        TOOL_DELEGATE,
        { task: "SHOULD_REJECT_CWD", name: "bad-cwd-child", cwd: "/tmp/unsupported-roam-cwd" },
        "roam-del-bad-cwd",
      );
    }
    if (userText.includes("ROAM_VERIFY_BUILTIN_COEXISTENCE")) {
      return makeCall(
        host,
        "codemode",
        {
          code: `await tools.${TOOL_RUNS}({action:"list"});
            await tools.${TOOL_INTERCOM}({action:"list"});
            await tools.${TOOL_DELEGATE}({task:"ROAM_NESTED_TASK", name:"Nested editor", readOnly:true});
            return { subagents: await api("pi__subagents__tools"), a2a: await api("pi__agent_to_agent__messages") };`,
        },
        "roam-check-builtins",
      );
    }
    if (userText.includes("ROAM_LIST_AFTER_RESTART")) {
      return makeCall(host, TOOL_RUNS, { action: "list" }, "roam-list-post-restart");
    }
    return makeText(host, "ROAM_MAIN_IDLE");
  };
}

async function waitForDurableQuiet(
  host: RoamHost,
  durable: unknown,
  description: string,
): Promise<void> {
  await callAsyncMethod(durable, "waitForIdle", host.backgroundContext);
  await pollUntil(
    () => {
      const wake = assertRecord(callMethod(durable, "wake"), "durable.wake()");
      return wake.active === false;
    },
    description,
    20_000,
  );
  await callAsyncMethod(durable, "waitForIdle", host.backgroundContext);
}

function readLocationEntry(
  openHarness: unknown,
  conversationKey: string,
  label: string,
): { readonly machine: string; readonly folder: string } {
  const rec = assertRecord(openHarness, label);
  const locations = assertRecord(rec.locations, `${label}.locations`);
  const table = assertRecord(locations.value, `${label}.locations.value`);
  const loc = assertRecord(table[conversationKey], `${label}.locations.value[${conversationKey}]`);
  const machine = assertString(loc.machine, `${label} machine`);
  const folder = assertString(loc.folder, `${label} folder`);
  assert.ok(machine.trim().length > 0, `${label} machine must be non-empty`);
  assert.ok(folder.trim().length > 0, `${label} folder must be non-empty`);
  return { machine, folder };
}

async function runRoamOrderScenario(options: {
  readonly host: RoamHost;
  readonly roamPluginDir: string;
  readonly orderLabel: string;
  readonly pluginFirst: boolean;
  readonly checks: CellCheckResult[];
}): Promise<void> {
  const { host, roamPluginDir, orderLabel, pluginFirst, checks } = options;
  await runCheck(
    checks,
    `roam (${orderLabel}): coexistence, scoping, inherited location, cwd reject & restart`,
    async () => {
      const builtInSubagents = assertString(
        host.builtInPlugin("subagents"),
        "builtInPlugin(subagents)",
      );
      const builtInA2a = assertString(
        host.builtInPlugin("agent-to-agent"),
        "builtInPlugin(agent-to-agent)",
      );
      const builtInTools = assertString(host.builtInPlugin("tools"), "builtInPlugin(tools)");
      const builtInEnvs = assertString(
        host.builtInPlugin("environments"),
        "builtInPlugin(environments)",
      );

      const serverPlugins = pluginFirst
        ? [roamPluginDir, host.testModelProvider]
        : [host.testModelProvider, roamPluginDir];
      const harnessPlugins = pluginFirst
        ? [roamPluginDir, builtInSubagents, builtInA2a, builtInTools, builtInEnvs]
        : [builtInSubagents, builtInA2a, builtInTools, builtInEnvs, roamPluginDir];

      const server = await Promise.resolve(
        host.testServer({ plugins: serverPlugins }, host.backgroundContext),
      );
      let harness: unknown;
      try {
        harness = await Promise.resolve(
          host.testHarness(
            server,
            { plugins: harnessPlugins, settings: "agent thing" },
            host.backgroundContext,
          ),
        );

        const openHarnessInit = await callAsyncMethod(harness, "harness", host.backgroundContext);
        const rootLoc = readLocationEntry(
          openHarnessInit,
          host.rootConversationKey,
          "root harness",
        );
        const markerFilename = "roam-inherited-location-marker.txt";
        const markerToken = `ROAM_LOC_MARKER_${Date.now()}`;
        writeFileSync(join(rootLoc.folder, markerFilename), `${markerToken}\n`);

        const state: RoamScenarioState = {
          mainToolsObserved: [],
          childToolsObserved: [],
          childTriedMainTool: false,
          childReadInheritedMarker: false,
          parentCompletionCount: 0,
          inFlightCompletionCount: 0,
          inFlightChildStarted: false,
          inFlightStartedResolver: undefined,
          inFlightRunId: 0,
          markerFilename,
          markerToken,
        };
        const inFlightStartedSignal = new Promise<void>((resolve) => {
          state.inFlightStartedResolver = resolve;
        });

        const installResponder = (afterRestart: boolean): void => {
          const responder = buildRoamResponder(host, state, afterRestart);
          callMethod(
            harness,
            "respond",
            Array.from({ length: 40 }, () => responder),
          );
        };

        installResponder(false);

        const ask1 = assertRecord(
          await callAsyncMethod(
            harness,
            "ask",
            "ROAM_PROBE_MAIN_AND_DELEGATE",
            host.backgroundContext,
          ),
          "ask1 result",
        );
        assert.equal(ask1.status, "done", `expected ask1 done, got ${JSON.stringify(ask1)}`);
        const ask1Results = assertArray(
          await callAsyncMethod(harness, "results"),
          "harness.results() after ask1",
        );
        const del1Result = assertRecord(
          ask1Results.findLast((entry) => isRecord(entry) && entry.tool === TOOL_DELEGATE),
          "ask1 delegate tool result",
        );
        assert.equal(del1Result.isError, false, `ask1 delegate failed: ${String(del1Result.text)}`);
        const del1Parsed: unknown = JSON.parse(assertString(del1Result.text, "ask1 delegate text"));
        const del1Rec = assertRecord(del1Parsed, "ask1 delegate JSON");
        const expectedRunId = assertNumber(del1Rec.runId, "ask1 delegate runId");
        const childConvId = assertNumber(del1Rec.conversationId, "ask1 delegate conversationId");

        assert.ok(
          state.mainToolsObserved.includes(TOOL_DELEGATE),
          `main missing ${TOOL_DELEGATE}; got ${JSON.stringify(state.mainToolsObserved)}`,
        );
        assert.ok(state.mainToolsObserved.includes(TOOL_RUNS), `main missing ${TOOL_RUNS}`);
        assert.ok(state.mainToolsObserved.includes(TOOL_INTERCOM), `main missing ${TOOL_INTERCOM}`);

        // Verify built-in pi__subagents__tools__* and pi__agent_to_agent__messages__* coexist in BOTH load orders.
        const rawSections = callMethod(harness, "sections");
        assert.ok(rawSections instanceof Map, "harness.sections() must return a Map");
        const codemodeSection: unknown = rawSections.get("codemode");
        assert.ok(
          typeof codemodeSection === "string" &&
            codemodeSection.includes("pi__subagents__tools") &&
            codemodeSection.includes("pi__agent_to_agent__messages"),
          `codemode section must list both built-in pi__subagents__tools and pi__agent_to_agent__messages alongside fitchmultz tools; got ${String(codemodeSection)}`,
        );
        // A second delegation can land in the same model request as the first
        // report. Let the responder observe this one before starting the script.
        const openHarness1 = await callAsyncMethod(harness, "harness", host.backgroundContext);
        const durable1 = assertRecord(openHarness1, "openHarness1").durable;
        await waitForDurableQuiet(host, durable1, "roam initial child & report quiet");
        const initialRoot = await callAsyncMethod(durable1, "root", host.backgroundContext);
        const firstEntries = await allConversationEntries(host, initialRoot);
        const report = firstEntries.find((entry) => entry.kind === "fitchmultz.subagents.report");
        assert.ok(
          report !== undefined,
          `No child report: ${JSON.stringify(firstEntries.map((entry) => entry.kind))}`,
        );
        const reportData = assertRecord(report.data, "child report");
        assert.deepEqual(reportData.drawn, {
          body: `CHILD_SCOPE_AND_LOC_OK:${state.markerToken}`,
          outcome: "answered",
        });
        assert.equal(
          state.parentCompletionCount,
          1,
          "parent must receive exactly one completion report",
        );
        const prevCoexistLen = assertArray(
          await callAsyncMethod(harness, "results"),
          "results before coexistence probe",
        ).length;
        const askCoexist = assertRecord(
          await callAsyncMethod(
            harness,
            "ask",
            "ROAM_VERIFY_BUILTIN_COEXISTENCE",
            host.backgroundContext,
          ),
          "askCoexist result",
        );
        assert.equal(askCoexist.status, "done");
        const coexistResult = assertRecord(
          assertArray(await callAsyncMethod(harness, "results"), "results after coexistence probe")
            .slice(prevCoexistLen)
            .findLast((entry) => isRecord(entry) && entry.tool === "codemode"),
          "codemode coexistence probe tool result",
        );
        assert.equal(
          coexistResult.isError,
          false,
          `built-in coexistence probe failed: ${String(coexistResult.text)}`,
        );
        const coexistText = assertString(coexistResult.text, "coexistence probe text");
        assert.ok(
          coexistText.includes("pi__subagents__tools__") || coexistText.includes("spawn"),
          `built-in pi__subagents__tools__* tools missing in ${orderLabel}: ${coexistText}`,
        );
        assert.ok(
          coexistText.includes("pi__agent_to_agent__messages__") ||
            (coexistText.includes("send") && coexistText.includes("list")),
          `built-in pi__agent_to_agent__messages__* tools missing in ${orderLabel}: ${coexistText}`,
        );

        await waitForDurableQuiet(host, durable1, "nested delegation and report");

        // Verify inherited Roam location: task-owned child inherits parent's live machine/folder
        // without creating a separate ConversationSettings row, AND proved real execution in rootLoc.folder
        // by reading the unique marker file via relative path!
        const childLocationsTable = assertRecord(
          assertRecord(assertRecord(openHarness1, "openHarness1").locations, "locations").value,
          "locations.value",
        );
        assert.equal(
          childLocationsTable[String(childConvId)],
          undefined,
          "task-owned child should inherit parent Location without a separate ConversationSettings row",
        );
        assert.equal(
          state.childReadInheritedMarker,
          true,
          `child must read ${markerFilename} from inherited Roam folder ${rootLoc.folder}`,
        );

        assert.equal(state.childTriedMainTool, true, "child scope probe must have run");
        assert.equal(
          state.childToolsObserved.includes(TOOL_DELEGATE),
          false,
          `child must NOT see main-only tool ${TOOL_DELEGATE}; got ${JSON.stringify(state.childToolsObserved)}`,
        );
        assert.equal(
          state.childToolsObserved.includes(TOOL_RUNS),
          false,
          `child must NOT see main-only tool ${TOOL_RUNS}`,
        );
        assert.ok(
          state.childToolsObserved.includes(TOOL_INTERCOM),
          `child must see intercom tool ${TOOL_INTERCOM}; got ${JSON.stringify(state.childToolsObserved)}`,
        );

        // Arbitrary unsupported cwd MUST be explicitly rejected!
        const prevResultsLen = assertArray(
          await callAsyncMethod(harness, "results"),
          "harness.results() before bad cwd",
        ).length;
        const askBadCwd = assertRecord(
          await callAsyncMethod(harness, "ask", "ROAM_REJECT_BAD_CWD", host.backgroundContext),
          "askBadCwd result",
        );
        assert.equal(askBadCwd.status, "done");
        const allBadCwdResults = assertArray(
          await callAsyncMethod(harness, "results"),
          "harness.results() after bad cwd",
        );
        const newResults = allBadCwdResults.slice(prevResultsLen);
        const badCwdToolResult = newResults.findLast(
          (entry) => isRecord(entry) && entry.tool === TOOL_DELEGATE,
        );
        const badRec = assertRecord(badCwdToolResult, "bad cwd delegate tool result (latest turn)");
        assert.equal(
          assertBoolean(badRec.isError, "bad cwd isError"),
          true,
          "arbitrary cwd in Roam must be explicitly rejected (isError: true)",
        );
        assert.match(
          assertString(badRec.text, "bad cwd error text"),
          /This host inherits its location\. Omit cwd\./,
          `unexpected cwd rejection message: ${String(badRec.text)}`,
        );

        // Start an in-flight running child, verify its status is "running" BEFORE restart, then restart worker!
        const prevInFlightLen = assertArray(
          await callAsyncMethod(harness, "results"),
          "results before in-flight child",
        ).length;
        const askInFlight = assertRecord(
          await callAsyncMethod(
            harness,
            "ask",
            "ROAM_START_INFLIGHT_CHILD",
            host.backgroundContext,
          ),
          "askInFlight",
        );
        assert.equal(askInFlight.status, "done");
        const inFlightResults = assertArray(
          await callAsyncMethod(harness, "results"),
          "results after in-flight child",
        ).slice(prevInFlightLen);
        const inFlightDel = assertRecord(
          inFlightResults.findLast((entry) => isRecord(entry) && entry.tool === TOOL_DELEGATE),
          "in-flight delegate tool result",
        );
        const inFlightParsed: unknown = JSON.parse(
          assertString(inFlightDel.text, "in-flight delegate text"),
        );
        state.inFlightRunId = assertNumber(
          assertRecord(inFlightParsed, "in-flight delegate JSON").runId,
          "inFlightRunId",
        );
        await inFlightStartedSignal;
        assert.equal(
          state.inFlightChildStarted,
          true,
          "in-flight child must be active before restart",
        );

        // Record exact pre-restart status of the in-flight run ("running").
        const prevInspectLen = assertArray(
          await callAsyncMethod(harness, "results"),
          "results before pre-restart inspect",
        ).length;
        await callAsyncMethod(
          harness,
          "ask",
          "ROAM_INSPECT_INFLIGHT_BEFORE_RESTART",
          host.backgroundContext,
        );
        const preRestartInspectResult = assertRecord(
          assertArray(await callAsyncMethod(harness, "results"), "pre-restart inspect results")
            .slice(prevInspectLen)
            .findLast((entry) => isRecord(entry) && entry.tool === TOOL_RUNS),
          "pre-restart inspect result",
        );
        const preRestartInspectJson: unknown = JSON.parse(
          assertString(preRestartInspectResult.text, "pre-restart inspect text"),
        );
        assert.equal(
          assertRecord(preRestartInspectJson, "pre-restart inspect JSON").status,
          "running",
          'in-flight run must report status "running" before harness.restart()',
        );

        await callAsyncMethod(harness, "restart", host.backgroundContext);
        installResponder(true);
        const openHarness2 = await callAsyncMethod(harness, "harness", host.backgroundContext);
        const durable2 = assertRecord(openHarness2, "openHarness2").durable;
        await waitForDurableQuiet(host, durable2, "roam post-restart in-flight child quiet");
        await pollUntil(
          async () => state.inFlightCompletionCount >= 1,
          "in-flight child completion after restart",
          15_000,
        );
        assert.equal(
          state.parentCompletionCount,
          1,
          `harness.restart() must not emit duplicate parent reports for completed run; count=${state.parentCompletionCount}`,
        );
        assert.equal(
          state.inFlightCompletionCount,
          1,
          `in-flight child must settle once after restart; count=${state.inFlightCompletionCount}`,
        );

        const askAfterRestart = assertRecord(
          await callAsyncMethod(harness, "ask", "ROAM_LIST_AFTER_RESTART", host.backgroundContext),
          "askAfterRestart",
        );
        assert.equal(askAfterRestart.status, "done");
        const postRestartResults = assertArray(
          await callAsyncMethod(harness, "results"),
          "post-restart results",
        );
        const listResult = assertRecord(
          postRestartResults.findLast((entry) => isRecord(entry) && entry.tool === TOOL_RUNS),
          "post-restart agent_runs list result",
        );
        assert.equal(
          listResult.isError,
          false,
          `post-restart list failed: ${String(listResult.text)}`,
        );
        const parsedList: unknown = JSON.parse(
          assertString(listResult.text, "post-restart list text"),
        );
        const runs = assertArray(assertRecord(parsedList, "parsed list").runs, "parsed list runs");
        const persistedCompleted = assertRecord(
          runs.find((entry) => isRecord(entry) && entry.runId === expectedRunId),
          `expected pre-restart runId=${expectedRunId} to survive harness.restart()`,
        );
        assert.equal(
          persistedCompleted.status,
          "answered",
          `persisted run ${expectedRunId} must retain status "answered", got ${String(persistedCompleted.status)}`,
        );
        const persistedInFlight = assertRecord(
          runs.find((entry) => isRecord(entry) && entry.runId === state.inFlightRunId),
          `expected in-flight runId=${state.inFlightRunId} to survive harness.restart() and settle`,
        );
        assert.equal(
          persistedInFlight.status,
          "answered",
          `resumed in-flight run ${state.inFlightRunId} must settle as "answered", got ${String(persistedInFlight.status)}`,
        );

        // Settled scripts keep no nested details. Read the persisted subjects after restart.
        const root = await callAsyncMethod(durable2, "root", host.backgroundContext);
        const entries = await allConversationEntries(host, root);
        const script = assertRecord(findToolResults(entries, "codemode").at(-1), "saved script");
        const calls = assertArray(
          assertRecord(script.details, "script details").calls,
          "script calls",
        );
        const subject = (name: string) =>
          assertRecord(
            calls.find((row) => isRecord(row) && row.name === name),
            name,
          ).subject;
        const nested = assertRecord(
          runs.find((row) => isRecord(row) && row.name === "Nested editor"),
          "nested run",
        );
        assert.deepEqual(subject(TOOL_DELEGATE), {
          action: "delegate",
          label: "Nested editor",
          conversation: String(nested.conversationId),
          forked: false,
          readOnly: true,
        });
        assert.deepEqual(subject(TOOL_RUNS), { action: "list", total: 1 });
        assert.deepEqual(subject(TOOL_INTERCOM), { action: "list", count: 2, status: "listed" });

        // 4. Zero withheld-tool diagnostics, zero server/harness errors!
        const serverErrors = assertArray(assertRecord(server, "server").errors, "server.errors");
        const harnessErrors = assertArray(
          assertRecord(harness, "harness").errors,
          "harness.errors",
        );
        assert.deepEqual(
          serverErrors,
          [],
          `Roam server reported errors (${orderLabel}): ${JSON.stringify(serverErrors)}`,
        );
        assert.deepEqual(
          harnessErrors,
          [],
          `Roam worker harness reported errors/withheld diagnostics (${orderLabel}): ${JSON.stringify(harnessErrors)}`,
        );

        return `${orderLabel}: 0 errors/withheld, scope enforced, cwd rejected, ${runs.length} runs and all three nested subjects survived restart`;
      } finally {
        try {
          if (harness !== undefined) {
            await callAsyncMethod(harness, "close", host.backgroundContext);
          }
        } finally {
          await callAsyncMethod(server, "close", host.backgroundContext);
        }
      }
    },
  );
}

async function main(): Promise<void> {
  const cellNum = Number(process.env.COMPAT_CELL);
  assert.ok(
    cellNum === 5 || cellNum === 6,
    `Expected COMPAT_CELL=5 or 6, got ${String(process.env.COMPAT_CELL)}`,
  );
  const cell: CellId = cellNum;
  const label = cell === 5 ? "Official Roam 1.12.0" : "Fitch Roam 1.12.0";
  const targetRoot = assertString(process.env.COMPAT_TARGET_ROOT, "COMPAT_TARGET_ROOT");
  const roamRoot = assertString(process.env.COMPAT_ROAM_ROOT, "COMPAT_ROAM_ROOT");
  const roamCli = assertString(process.env.COMPAT_ROAM_CLI, "COMPAT_ROAM_CLI");
  const expectedAncestor = assertString(
    process.env.COMPAT_EXPECTED_ANCESTOR,
    "COMPAT_EXPECTED_ANCESTOR",
  );
  const reportFile = process.env.COMPAT_REPORT_FILE;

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
    await runCheck(checks, "roam: Chord discovers and builds worker + web", () =>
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
    await runRoamOverseerCheckpointRestartCheck({
      host: loaded.host,
      roamPluginDir: targetRoot,
      checks,
    });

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
