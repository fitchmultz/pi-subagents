import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../src/shared/unknown.ts";
import type { RoamHost } from "./cell-roam.ts";
import {
  assertArray,
  assertNumber,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  pollUntil,
  runCheck,
} from "./common.ts";
import {
  allConversationEntries,
  findToolResults,
  lastNonSystemMessage,
  latestUserText,
  messageText,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";

const TOOL_DELEGATE = "fitchmultz__subagents__tools__delegate";
const TOOL_RUNS = "fitchmultz__subagents__tools__agent_runs";
const TOOL_INTERCOM = "fitchmultz__subagents__tools__intercom";
const SETTINGS_TOOLS = [
  "fitchmultz__subagents__tools__config",
  "fitchmultz__subagents__tools__make",
  "fitchmultz__subagents__tools__switch",
] as const;

async function settingsTools(conversation: unknown, context: unknown) {
  const agent = assertRecord(await callAsyncMethod(conversation, "agent", context), "agent");
  const callable = new Set(
    assertArray(agent["callable"], "agent.callable").map(
      (tool) => assertRecord(tool, "callable tool")["name"],
    ),
  );
  return SETTINGS_TOOLS.filter((name) => callable.has(name));
}

function requestToolNames(requestContext: Record<string, unknown>): readonly string[] {
  const direct = requestContext["tools"];
  if (Array.isArray(direct)) {
    return direct.flatMap((t) => (isRecord(t) && typeof t["name"] === "string" ? [t["name"]] : []));
  }
  const messages = requestContext["messages"];
  if (!Array.isArray(messages)) {
    return [];
  }
  const names = new Set<string>();
  for (const msg of messages) {
    if (!isRecord(msg) || msg["role"] !== "system") {
      continue;
    }
    if (Array.isArray(msg["toolsAdded"])) {
      for (const tool of msg["toolsAdded"]) {
        if (isRecord(tool) && typeof tool["name"] === "string") {
          names.add(tool["name"]);
        }
      }
    }
    if (Array.isArray(msg["toolsRemoved"])) {
      for (const name of msg["toolsRemoved"]) {
        if (typeof name === "string") {
          names.delete(name);
        }
      }
    }
  }
  return [...names];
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

interface RoamScenarioState {
  mainToolsObserved: readonly string[];
  childToolsObserved: readonly string[];
  parentCompletionCount: number;
  inFlightCompletionCount: number;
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
    if (info.last?.["role"] === "toolResult") {
      if (info.last["toolName"] === TOOL_DELEGATE) {
        const failedMainOnly = info.last["isError"] === true;
        if (!failedMainOnly) {
          return makeText(host, "CHILD_SCOPE_LEAKED_BAD");
        }
        return makeCall(host, "read", { path: state.markerFilename }, "child-read-inherited-loc");
      }
      if (info.last["toolName"] === "read") {
        const sawMarker =
          info.last["isError"] !== true && messageText(info.last).includes(state.markerToken);
        return makeText(
          host,
          sawMarker
            ? `CHILD_SCOPE_AND_LOC_OK:${state.markerToken}`
            : `CHILD_READ_MARKER_FAILED:${messageText(info.last)}`,
        );
      }
    }
    state.childToolsObserved = info.tools;
    return makeCall(
      host,
      TOOL_DELEGATE,
      { task: "NESTED_UNAUTHORIZED", name: "illegal-grandchild" },
      "child-illegal-delegate",
    );
  }
  if (info.userText.includes("ROAM_INFLIGHT_ACROSS_RESTART")) {
    if (!afterRestart) {
      state.inFlightStartedResolver?.();
      const signal = isRecord(info.callOptions) ? info.callOptions["signal"] : undefined;
      return new Promise((_resolve, reject) => {
        if (signal instanceof AbortSignal) {
          signal.addEventListener("abort", () => reject(new Error("RESTART_INTERRUPTED")), {
            once: true,
          });
        }
      });
    }
    return info.last?.["role"] === "toolResult"
      ? makeText(host, "INFLIGHT_CHILD_RESUMED_AFTER_RESTART")
      : makeCall(host, TOOL_INTERCOM, { action: "status" }, "legacy-child-intercom");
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
    if (last?.["role"] === "toolResult") {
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
        { task: "ROAM_INFLIGHT_ACROSS_RESTART", name: "roam-inflight-child", readOnly: true },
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
    if (userText.includes("ROAM_INTERCOM_STATUS")) {
      return makeCall(host, TOOL_INTERCOM, { action: "status" }, "intercom-without-bridge");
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

function readLocationEntry(
  openHarness: unknown,
  conversationKey: string,
  label: string,
): { readonly machine: string; readonly folder: string } {
  const rec = assertRecord(openHarness, label);
  const locations = assertRecord(rec["locations"], `${label}.locations`);
  const table = assertRecord(locations["value"], `${label}.locations.value`);
  const loc = assertRecord(table[conversationKey], `${label}.locations.value[${conversationKey}]`);
  const machine = assertString(loc["machine"], `${label} machine`);
  const folder = assertString(loc["folder"], `${label} folder`);
  assert.ok(machine.trim().length > 0, `${label} machine must be non-empty`);
  assert.ok(folder.trim().length > 0, `${label} folder must be non-empty`);
  return { machine, folder };
}

export async function runRoamOrderScenario(options: {
  readonly host: RoamHost;
  readonly roamPluginDir: string;
  readonly orderLabel: string;
  readonly pluginFirst: boolean;
  readonly checks: CellCheckResult[];
}): Promise<void> {
  const { host, roamPluginDir, orderLabel, pluginFirst, checks } = options;
  await runCheck(
    checks,
    `roam (${orderLabel}): coexistence, scoping, inherited location, optional bridge & restart`,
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
          parentCompletionCount: 0,
          inFlightCompletionCount: 0,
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
        assert.equal(ask1["status"], "done", `expected ask1 done, got ${JSON.stringify(ask1)}`);
        const ask1Results = assertArray(
          await callAsyncMethod(harness, "results"),
          "harness.results() after ask1",
        );
        const del1Result = assertRecord(
          ask1Results.findLast((entry) => isRecord(entry) && entry["tool"] === TOOL_DELEGATE),
          "ask1 delegate tool result",
        );
        assert.equal(
          del1Result["isError"],
          false,
          `ask1 delegate failed: ${String(del1Result["text"])}`,
        );
        const del1Parsed: unknown = JSON.parse(
          assertString(del1Result["text"], "ask1 delegate text"),
        );
        const del1Rec = assertRecord(del1Parsed, "ask1 delegate JSON");
        const expectedRunId = assertNumber(del1Rec["runId"], "ask1 delegate runId");
        const childConvId = assertNumber(del1Rec["conversationId"], "ask1 delegate conversationId");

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
        const durable1 = assertRecord(openHarness1, "openHarness1")["durable"];
        await waitForHarnessQuiet(host, durable1, "roam initial child & report quiet");
        const initialRoot = await callAsyncMethod(durable1, "root", host.backgroundContext);
        assert.deepEqual(await settingsTools(initialRoot, host.backgroundContext), SETTINGS_TOOLS);
        const initialChild = await callAsyncMethod(
          durable1,
          "conversation",
          childConvId,
          host.backgroundContext,
        );
        assert.deepEqual(await settingsTools(initialChild, host.backgroundContext), []);
        const firstEntries = await allConversationEntries(host, initialRoot);
        const report = firstEntries.find(
          (entry) => entry["kind"] === "fitchmultz.subagents.report",
        );
        assert.ok(
          report !== undefined,
          `No child report: ${JSON.stringify(firstEntries.map((entry) => entry["kind"]))}`,
        );
        const reportData = assertRecord(report["data"], "child report");
        const drawn = assertRecord(reportData["drawn"], "child report drawn");
        assert.equal(drawn["body"], `CHILD_SCOPE_AND_LOC_OK:${state.markerToken}`);
        assert.equal(drawn["outcome"], "answered");
        assert.ok(typeof drawn["usage"] === "string" && /tokens/u.test(drawn["usage"]));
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
        assert.equal(askCoexist["status"], "done");
        const coexistResult = assertRecord(
          assertArray(await callAsyncMethod(harness, "results"), "results after coexistence probe")
            .slice(prevCoexistLen)
            .findLast((entry) => isRecord(entry) && entry["tool"] === "codemode"),
          "codemode coexistence probe tool result",
        );
        assert.equal(
          coexistResult["isError"],
          false,
          `built-in coexistence probe failed: ${String(coexistResult["text"])}`,
        );
        const coexistText = assertString(coexistResult["text"], "coexistence probe text");
        assert.ok(
          coexistText.includes("pi__subagents__tools__") || coexistText.includes("spawn"),
          `built-in pi__subagents__tools__* tools missing in ${orderLabel}: ${coexistText}`,
        );
        assert.ok(
          coexistText.includes("pi__agent_to_agent__messages__") ||
            (coexistText.includes("send") && coexistText.includes("list")),
          `built-in pi__agent_to_agent__messages__* tools missing in ${orderLabel}: ${coexistText}`,
        );

        await waitForHarnessQuiet(host, durable1, "nested delegation and report");

        // Verify inherited Roam location: task-owned child inherits parent's live machine/folder
        // without creating a separate ConversationSettings row, AND proved real execution in rootLoc.folder
        // by reading the unique marker file via relative path!
        const childLocationsTable = assertRecord(
          assertRecord(assertRecord(openHarness1, "openHarness1")["locations"], "locations")[
            "value"
          ],
          "locations.value",
        );
        assert.equal(
          childLocationsTable[String(childConvId)],
          undefined,
          "task-owned child should inherit parent Location without a separate ConversationSettings row",
        );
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

        const probe = async (prompt: string, tool: string) => {
          const before = assertArray(callMethod(harness, "results"), "before probe").length;
          const asked = await callAsyncMethod(harness, "ask", prompt, host.backgroundContext);
          assert.equal(assertRecord(asked, prompt)["status"], "done");
          const results = assertArray(callMethod(harness, "results"), prompt).slice(before);
          return assertRecord(
            results.find((entry) => isRecord(entry) && entry["tool"] === tool),
            tool,
          );
        };
        const status = await probe("ROAM_INTERCOM_STATUS", TOOL_INTERCOM);
        assert.equal(status["isError"], false);
        const connection: unknown = JSON.parse(assertString(status["text"], "status"));
        assert.equal(assertRecord(connection, "Intercom status")["externalTransport"], false);
        if (typeof assertRecord(openHarness1, "open harness")["moveLocation"] !== "function") {
          const bad = await probe("ROAM_REJECT_BAD_CWD", TOOL_DELEGATE);
          assert.equal(bad["isError"], true);
          assert.match(
            assertString(bad["text"], "cwd rejection"),
            /This host inherits its location\. Omit cwd\./,
          );
        }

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
        assert.equal(askInFlight["status"], "done");
        const inFlightResults = assertArray(
          await callAsyncMethod(harness, "results"),
          "results after in-flight child",
        ).slice(prevInFlightLen);
        const inFlightDel = assertRecord(
          inFlightResults.findLast((entry) => isRecord(entry) && entry["tool"] === TOOL_DELEGATE),
          "in-flight delegate tool result",
        );
        const inFlightParsed: unknown = JSON.parse(
          assertString(inFlightDel["text"], "in-flight delegate text"),
        );
        const inFlightRun = assertRecord(inFlightParsed, "in-flight delegate JSON");
        state.inFlightRunId = assertNumber(inFlightRun["runId"], "inFlightRunId");
        const inFlightId = assertNumber(inFlightRun["conversationId"], "in-flight conversation");
        await inFlightStartedSignal;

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
            .findLast((entry) => isRecord(entry) && entry["tool"] === TOOL_RUNS),
          "pre-restart inspect result",
        );
        const preRestartInspectJson: unknown = JSON.parse(
          assertString(preRestartInspectResult["text"], "pre-restart inspect text"),
        );
        assert.equal(
          assertRecord(preRestartInspectJson, "pre-restart inspect JSON")["status"],
          "running",
          'in-flight run must report status "running" before harness.restart()',
        );

        const inFlightChild = await callAsyncMethod(
          durable1,
          "conversation",
          inFlightId,
          host.backgroundContext,
        );
        assert.deepEqual(await settingsTools(inFlightChild, host.backgroundContext), []);
        // A child persisted before the settings kind existed only selected this extension.
        await callAsyncMethod(
          inFlightChild,
          "configure",
          { extensions: [{ name: "fitchmultz.subagents" }] },
          host.backgroundContext,
        );
        await callAsyncMethod(harness, "restart", host.backgroundContext);
        installResponder(true);
        const openHarness2 = await callAsyncMethod(harness, "harness", host.backgroundContext);
        const durable2 = assertRecord(openHarness2, "openHarness2")["durable"];
        // Let Roam resume the worker after readiness; Durable's waitForIdle also starts scheduling.
        await pollUntil(
          async () => state.inFlightCompletionCount >= 1,
          "in-flight child completion after restart",
          15_000,
        );
        await waitForHarnessQuiet(host, durable2, "roam post-restart in-flight child quiet");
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

        const resumedChild = await callAsyncMethod(
          durable2,
          "conversation",
          inFlightId,
          host.backgroundContext,
        );
        const childEntries = await allConversationEntries(host, resumedChild);
        const legacyIntercom = findToolResults(childEntries, TOOL_INTERCOM).at(-1);
        assert.equal(
          legacyIntercom?.["isError"],
          false,
          `the legacy child must still be able to call Intercom: ${messageText(legacyIntercom)}`,
        );

        const askAfterRestart = assertRecord(
          await callAsyncMethod(harness, "ask", "ROAM_LIST_AFTER_RESTART", host.backgroundContext),
          "askAfterRestart",
        );
        assert.equal(askAfterRestart["status"], "done");
        const postRestartResults = assertArray(
          await callAsyncMethod(harness, "results"),
          "post-restart results",
        );
        const listResult = assertRecord(
          postRestartResults.findLast((entry) => isRecord(entry) && entry["tool"] === TOOL_RUNS),
          "post-restart agent_runs list result",
        );
        assert.equal(
          listResult["isError"],
          false,
          `post-restart list failed: ${String(listResult["text"])}`,
        );
        const parsedList: unknown = JSON.parse(
          assertString(listResult["text"], "post-restart list text"),
        );
        const runs = assertArray(
          assertRecord(parsedList, "parsed list")["runs"],
          "parsed list runs",
        );
        const persistedCompleted = assertRecord(
          runs.find((entry) => isRecord(entry) && entry["runId"] === expectedRunId),
          `expected pre-restart runId=${expectedRunId} to survive harness.restart()`,
        );
        assert.equal(
          persistedCompleted["status"],
          "answered",
          `persisted run ${expectedRunId} must retain status "answered", got ${String(persistedCompleted["status"])}`,
        );
        const persistedInFlight = assertRecord(
          runs.find((entry) => isRecord(entry) && entry["runId"] === state.inFlightRunId),
          `expected in-flight runId=${state.inFlightRunId} to survive harness.restart() and settle`,
        );
        assert.equal(
          persistedInFlight["status"],
          "answered",
          `resumed in-flight run ${state.inFlightRunId} must settle as "answered", got ${String(persistedInFlight["status"])}`,
        );

        // Settled scripts keep no nested details. Read the persisted subjects after restart.
        const root = await callAsyncMethod(durable2, "root", host.backgroundContext);
        const entries = await allConversationEntries(host, root);
        const script = assertRecord(findToolResults(entries, "codemode").at(-1), "saved script");
        const calls = assertArray(
          assertRecord(script["details"], "script details")["calls"],
          "script calls",
        );
        const subject = (name: string) =>
          assertRecord(
            calls.find((row) => isRecord(row) && row["name"] === name),
            name,
          )["subject"];
        const nested = assertRecord(
          runs.find((row) => isRecord(row) && row["name"] === "Nested editor"),
          "nested run",
        );
        assert.deepEqual(subject(TOOL_DELEGATE), {
          action: "delegate",
          label: "Nested editor",
          conversation: String(nested["conversationId"]),
          forked: false,
          readOnly: true,
        });
        assert.deepEqual(subject(TOOL_RUNS), { action: "list", total: 1 });
        assert.deepEqual(subject(TOOL_INTERCOM), { action: "list", count: 2, status: "listed" });

        // 4. Zero withheld-tool diagnostics, zero server/harness errors!
        const serverErrors = assertArray(assertRecord(server, "server")["errors"], "server.errors");
        const harnessErrors = assertArray(
          assertRecord(harness, "harness")["errors"],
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

        return `${orderLabel}: 0 errors/withheld, scope enforced, no bridge, ${runs.length} runs and all three nested subjects survived restart`;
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
