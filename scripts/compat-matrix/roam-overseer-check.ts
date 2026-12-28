import assert from "node:assert/strict";
import { isRecord } from "../../src/shared/unknown.ts";
import { allConversationEntries } from "./durable-helpers.ts";
import {
  assertArray,
  assertNumber,
  assertRecord,
  assertSame,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  type DynamicFn,
  pollUntil,
  runCheck,
} from "./common.ts";

const TOOL_DELEGATE = "fitchmultz__subagents__tools__delegate";
const TOOL_RUNS = "fitchmultz__subagents__tools__agent_runs";
const CHILD_TASK = "ROAM_OVERSEER_ERROR_STREAK_TASK";
const CHILD_NAME = "roam-overseer-child";
const FINAL_ANSWER = "ROAM_OVERSEER_APPROVED_OK";
const PROBE_FILES = [
  "nonexistent-overseer-probe-1.txt",
  "nonexistent-overseer-probe-2.txt",
  "nonexistent-overseer-probe-3.txt",
] as const;

export interface RoamOverseerHost {
  readonly backgroundContext: unknown;
  readonly testServer: DynamicFn;
  readonly testHarness: DynamicFn;
  readonly builtInPlugin: DynamicFn;
  readonly testModelProvider: string;
  readonly fauxAssistantMessage: DynamicFn;
  readonly fauxText: DynamicFn;
  readonly fauxToolCall: DynamicFn;
}

interface OverseerScenarioState {
  runId: number;
  checkpointId: number;
  verifiedErrorTurns: number;
  approvalDispatched: boolean;
  childRanTurn4BeforeApproval: boolean;
  childCompletedAfterApproval: boolean;
  readonly escalationNotices: string[];
  readonly finalCompletionNotices: string[];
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

function readToolResults(
  requestContext: Record<string, unknown>,
): readonly Record<string, unknown>[] {
  const msgs = assertArray(requestContext.messages, "requestContext.messages");
  const results: Record<string, unknown>[] = [];
  for (const msg of msgs) {
    if (isRecord(msg) && msg.role === "toolResult" && msg.toolName === "read") {
      results.push(msg);
    }
  }
  return results;
}

function makeCall(
  host: RoamOverseerHost,
  name: string,
  args: Record<string, unknown>,
  id: string,
): unknown {
  const call = host.fauxToolCall(name, args, { id });
  return host.fauxAssistantMessage([call], { stopReason: "toolUse" });
}

function makeText(host: RoamOverseerHost, text: string): unknown {
  return host.fauxAssistantMessage([host.fauxText(text)]);
}

async function waitForDurableQuiet(
  host: RoamOverseerHost,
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

async function askForToolJson(
  host: RoamOverseerHost,
  harness: unknown,
  prompt: string,
  toolName: string,
  label: string,
): Promise<Record<string, unknown>> {
  const prevLen = assertArray(
    await callAsyncMethod(harness, "results"),
    `${label}: results before ask`,
  ).length;
  const askResult = assertRecord(
    await callAsyncMethod(harness, "ask", prompt, host.backgroundContext),
    `${label}: ask result`,
  );
  assert.equal(
    askResult.status,
    "done",
    `${label}: expected done, got ${JSON.stringify(askResult)}`,
  );
  const results = assertArray(
    await callAsyncMethod(harness, "results"),
    `${label}: results after ask`,
  ).slice(prevLen);
  const entry = assertRecord(
    results.findLast((item) => isRecord(item) && item.tool === toolName),
    `${label}: missing ${toolName} tool result`,
  );
  assert.equal(entry.isError, false, `${label}: ${toolName} failed: ${String(entry.text)}`);
  const parsed: unknown = JSON.parse(assertString(entry.text, `${label}: ${toolName} text`));
  return assertRecord(parsed, `${label}: ${toolName} JSON`);
}

function findRunById(
  listJson: Record<string, unknown>,
  runId: number,
  label: string,
): Record<string, unknown> {
  const runs = assertArray(listJson.runs, `${label}: runs`);
  return assertRecord(
    runs.find((entry) => isRecord(entry) && entry.runId === runId),
    `${label}: missing runId=${runId} in ${JSON.stringify(runs)}`,
  );
}

function assertActiveCheckpoint(
  run: Record<string, unknown>,
  runId: number,
  label: string,
): number {
  assert.equal(
    run.status,
    "running",
    `${label}: expected status "running", got ${String(run.status)}`,
  );
  const checkpoint = assertRecord(run.checkpoint, `${label}: run.checkpoint`);
  assert.equal(
    checkpoint.runId,
    runId,
    `${label}: checkpoint.runId mismatch (${String(checkpoint.runId)} vs ${runId})`,
  );
  const checkpointId = assertNumber(checkpoint.checkpointId, `${label}: checkpoint.checkpointId`);
  assert.ok(
    Number.isInteger(checkpointId) && checkpointId > 0,
    `${label}: expected positive integer checkpointId, got ${checkpointId}`,
  );
  return checkpointId;
}

function routeChildRequest(
  host: RoamOverseerHost,
  state: OverseerScenarioState,
  afterRestart: boolean,
  ctx: Record<string, unknown>,
): unknown {
  if (!latestUserText(ctx).includes(CHILD_TASK)) {
    return undefined;
  }
  const results = readToolResults(ctx);
  const nextProbe = PROBE_FILES[results.length];
  if (nextProbe !== undefined) {
    return makeCall(host, "read", { path: nextProbe }, `overseer-probe-${results.length + 1}`);
  }
  state.verifiedErrorTurns = results.filter((entry) => entry.isError === true).length;
  if (!afterRestart || !state.approvalDispatched) {
    state.childRanTurn4BeforeApproval = true;
    return makeText(host, "CHILD_RAN_TURN_4_BEFORE_APPROVAL_BAD");
  }
  state.childCompletedAfterApproval = true;
  return makeText(host, FINAL_ANSWER);
}

function buildOverseerResponder(
  host: RoamOverseerHost,
  state: OverseerScenarioState,
  afterRestart: boolean,
): (requestContext: unknown) => unknown {
  return (requestContext: unknown): unknown => {
    const ctx = assertRecord(requestContext, "roam overseer faux requestContext");
    const childReply = routeChildRequest(host, state, afterRestart, ctx);
    if (childReply !== undefined) {
      return childReply;
    }
    const last = lastNonSystemMessage(ctx);
    if (last?.role === "toolResult") {
      return makeText(host, "MAIN_TOOL_ACK");
    }
    const userText = latestUserText(ctx);
    if (
      userText.includes("checkpointId") &&
      userText.includes("3 consecutive turns reported tool errors.")
    ) {
      state.escalationNotices.push(userText);
      return makeText(host, "MAIN_SAW_OVERSEER_ESCALATION");
    }
    if (userText.includes(FINAL_ANSWER)) {
      state.finalCompletionNotices.push(userText);
      return makeText(host, "MAIN_GOT_OVERSEER_COMPLETION");
    }
    if (userText.includes("ROAM_OVERSEER_DELEGATE_CHILD")) {
      return makeCall(
        host,
        TOOL_DELEGATE,
        { task: CHILD_TASK, name: CHILD_NAME },
        "roam-overseer-delegate",
      );
    }
    if (userText.includes("ROAM_OVERSEER_LIST_BEFORE_RESTART")) {
      return makeCall(host, TOOL_RUNS, { action: "list" }, "roam-overseer-list-before");
    }
    if (userText.includes("ROAM_OVERSEER_LIST_AFTER_RESTART")) {
      return makeCall(host, TOOL_RUNS, { action: "list" }, "roam-overseer-list-after");
    }
    if (userText.includes("ROAM_OVERSEER_APPROVE_CHECKPOINT")) {
      state.approvalDispatched = true;
      return makeCall(
        host,
        TOOL_RUNS,
        { action: "continue", runId: state.runId, checkpointId: state.checkpointId },
        "roam-overseer-approve",
      );
    }
    if (userText.includes("ROAM_OVERSEER_LIST_AFTER_SETTLE")) {
      return makeCall(host, TOOL_RUNS, { action: "list" }, "roam-overseer-list-final");
    }
    return makeText(host, "ROAM_OVERSEER_MAIN_IDLE");
  };
}

function assertCleanErrors(server: unknown, harness: unknown): void {
  const serverErrors = assertArray(assertRecord(server, "server").errors, "server.errors");
  const harnessErrors = assertArray(assertRecord(harness, "harness").errors, "harness.errors");
  assert.deepEqual(
    serverErrors,
    [],
    `Roam server reported errors during Overseer scenario: ${JSON.stringify(serverErrors)}`,
  );
  assert.deepEqual(
    harnessErrors,
    [],
    `Roam harness reported errors during Overseer scenario: ${JSON.stringify(harnessErrors)}`,
  );
}

async function openDurableFromHarness(
  host: RoamOverseerHost,
  harness: unknown,
  label: string,
): Promise<unknown> {
  const openHarness = await callAsyncMethod(harness, "harness", host.backgroundContext);
  return assertRecord(openHarness, label).durable;
}

export async function runRoamOverseerCheckpointRestartCheck(options: {
  readonly host: RoamOverseerHost;
  readonly roamPluginDir: string;
  readonly checks: CellCheckResult[];
}): Promise<void> {
  const { host, roamPluginDir, checks } = options;
  await runCheck(
    checks,
    "roam: built-in Overseer afterTools checkpoint (3 tool-error streak) survives harness.restart() & approval",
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

      const server = await Promise.resolve(
        host.testServer(
          { plugins: [roamPluginDir, host.testModelProvider] },
          host.backgroundContext,
        ),
      );
      let harness: unknown;
      try {
        harness = await Promise.resolve(
          host.testHarness(
            server,
            {
              plugins: [roamPluginDir, builtInSubagents, builtInA2a, builtInTools, builtInEnvs],
              settings: "agent thing",
            },
            host.backgroundContext,
          ),
        );

        const state: OverseerScenarioState = {
          runId: 0,
          checkpointId: 0,
          verifiedErrorTurns: 0,
          approvalDispatched: false,
          childRanTurn4BeforeApproval: false,
          childCompletedAfterApproval: false,
          escalationNotices: [],
          finalCompletionNotices: [],
        };

        const installResponder = (afterRestart: boolean): void => {
          const responder = buildOverseerResponder(host, state, afterRestart);
          callMethod(
            harness,
            "respond",
            Array.from({ length: 40 }, () => responder),
          );
        };

        installResponder(false);

        const delJson = await askForToolJson(
          host,
          harness,
          "ROAM_OVERSEER_DELEGATE_CHILD",
          TOOL_DELEGATE,
          "overseer delegate",
        );
        state.runId = assertNumber(delJson.runId, "overseer delegate runId");

        const durable1 = await openDurableFromHarness(host, harness, "openHarness1");
        await pollUntil(
          () => state.escalationNotices.length >= 1,
          "parent Overseer checkpoint escalation notice",
          20_000,
        );
        await waitForDurableQuiet(host, durable1, "Overseer checkpoint signal-only sleep");

        const wakeBeforeRestart = assertRecord(
          callMethod(durable1, "wake"),
          "durable1.wake() at checkpoint sleep",
        );
        assert.equal(
          wakeBeforeRestart.active,
          false,
          `checkpoint sleep must have durable.wake().active === false, got ${JSON.stringify(wakeBeforeRestart)}`,
        );
        assert.equal(
          wakeBeforeRestart.at,
          undefined,
          `signal-only checkpoint sleep must not schedule a timer deadline, got ${JSON.stringify(wakeBeforeRestart)}`,
        );

        const preListJson = await askForToolJson(
          host,
          harness,
          "ROAM_OVERSEER_LIST_BEFORE_RESTART",
          TOOL_RUNS,
          "pre-restart agent_runs list",
        );
        const preRun = findRunById(preListJson, state.runId, "pre-restart list");
        const preCheckpointId = assertActiveCheckpoint(preRun, state.runId, "pre-restart run");
        state.checkpointId = preCheckpointId;

        const firstNotice = assertString(
          state.escalationNotices[0],
          "parent escalation notice text",
        );
        assert.ok(
          firstNotice.includes(`checkpointId ${preCheckpointId}`),
          `parent escalation notice must reference checkpointId ${preCheckpointId}; got: ${firstNotice}`,
        );
        assert.equal(
          state.childRanTurn4BeforeApproval,
          false,
          "child must pause at Overseer checkpoint before turn 4",
        );

        await waitForDurableQuiet(host, durable1, "quiet before harness.restart()");
        await callAsyncMethod(harness, "restart", host.backgroundContext);
        installResponder(true);

        const durable2 = await openDurableFromHarness(host, harness, "openHarness2");
        await waitForDurableQuiet(host, durable2, "post-restart sleeping checkpoint quiet");

        const wakeAfterRestart = assertRecord(
          callMethod(durable2, "wake"),
          "durable2.wake() after restart",
        );
        assert.equal(
          wakeAfterRestart.active,
          false,
          `checkpoint must remain in signal-only sleep after restart, got ${JSON.stringify(wakeAfterRestart)}`,
        );
        assert.equal(
          state.escalationNotices.length,
          1,
          `harness.restart() must not duplicate Overseer escalation notice; count=${state.escalationNotices.length}`,
        );

        assert.equal(
          state.childRanTurn4BeforeApproval,
          false,
          "child must remain fenced after harness.restart() until explicit checkpoint approval",
        );
        const postListJson = await askForToolJson(
          host,
          harness,
          "ROAM_OVERSEER_LIST_AFTER_RESTART",
          TOOL_RUNS,
          "post-restart agent_runs list",
        );
        const postRun = findRunById(postListJson, state.runId, "post-restart list");
        const postCheckpointId = assertActiveCheckpoint(postRun, state.runId, "post-restart run");
        assertSame(
          postCheckpointId,
          preCheckpointId,
          `runId=${state.runId} must preserve exact checkpointId=${preCheckpointId} across harness.restart(), got ${postCheckpointId}`,
        );

        const approveJson = await askForToolJson(
          host,
          harness,
          "ROAM_OVERSEER_APPROVE_CHECKPOINT",
          TOOL_RUNS,
          "approve Overseer checkpoint",
        );
        assert.equal(
          approveJson.status,
          "approved",
          `expected continue approval status "approved", got ${JSON.stringify(approveJson)}`,
        );
        assert.equal(approveJson.runId, state.runId);
        assert.equal(approveJson.checkpointId, preCheckpointId);

        await pollUntil(
          () => state.finalCompletionNotices.length >= 1,
          "parent final completion notice after Overseer approval",
          20_000,
        );
        await waitForDurableQuiet(host, durable2, "durable quiet after Overseer approval");
        const root = await callAsyncMethod(durable2, "root", host.backgroundContext);
        const entries = await allConversationEntries(host, root);
        const drawn = (kind: string) =>
          entries
            .filter((entry) => entry.kind === `fitchmultz.subagents.${kind}`)
            .map((entry) => entry.data);
        assert.deepEqual(drawn("checkpoint"), [
          {
            harness: "drawn",
            author: { kind: "plugin", plugin: "fitchmultz.subagents", name: "Overseer" },
            drawn: { label: CHILD_NAME, reason: "3 consecutive turns reported tool errors." },
          },
        ]);
        assert.deepEqual(drawn("report"), [
          {
            harness: "drawn",
            author: {
              kind: "subagent",
              conversation: String(delJson.conversationId),
              name: CHILD_NAME,
              outcome: "answered",
            },
            drawn: { body: FINAL_ANSWER, outcome: "answered" },
          },
        ]);
        assert.equal(
          state.finalCompletionNotices[0]?.includes(`runId ${state.runId}) answered`),
          true,
        );

        const settledListJson = await askForToolJson(
          host,
          harness,
          "ROAM_OVERSEER_LIST_AFTER_SETTLE",
          TOOL_RUNS,
          "post-settlement agent_runs list",
        );
        const settledRun = findRunById(settledListJson, state.runId, "post-settlement list");
        assert.equal(
          settledRun.status,
          "answered",
          `expected settled run status "answered", got ${String(settledRun.status)}`,
        );
        assert.equal(
          settledRun.checkpoint,
          undefined,
          `settled run must clear checkpoint, got ${JSON.stringify(settledRun.checkpoint)}`,
        );
        assert.equal(
          settledRun.checkpointId,
          undefined,
          `settled run must have checkpointId === undefined, got ${String(settledRun.checkpointId)}`,
        );
        assert.equal(
          state.verifiedErrorTurns,
          3,
          `expected 3 consecutive tool-error turns before checkpoint, saw ${state.verifiedErrorTurns}`,
        );
        assert.equal(
          state.childRanTurn4BeforeApproval,
          false,
          "child must never execute turn 4 before explicit checkpoint approval",
        );
        assert.equal(
          state.childCompletedAfterApproval,
          true,
          "child must complete turn 4 after restart and checkpoint approval",
        );
        assert.equal(
          state.finalCompletionNotices.length,
          1,
          `parent must receive exactly 1 final completion notice, got ${state.finalCompletionNotices.length}`,
        );
        assert.ok(
          assertString(state.finalCompletionNotices[0], "final completion notice").includes(
            FINAL_ANSWER,
          ),
          `final completion notice must include ${FINAL_ANSWER}`,
        );
        assertCleanErrors(server, harness);

        return `runId=${state.runId}, checkpointId=${preCheckpointId} survived harness.restart(), approved -> answered (0 errors)`;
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
