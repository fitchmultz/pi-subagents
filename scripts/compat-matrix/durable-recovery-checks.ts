import assert from "node:assert/strict";
import { join } from "node:path";
import { isRecord } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertBoolean,
  assertNumber,
  assertRecord,
  assertSame,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  createShortTempDir,
  getProp,
  pollUntil,
  removeTempDir,
  runCheck,
} from "./common.ts";
import {
  allConversationEntries,
  createRoutedResponder,
  type DurableHost,
  findToolResults,
  flattenStorageWrites,
  getFauxHelpers,
  lastNonSystemMessage,
  latestUserText,
  makeTextMessage,
  makeToolCallMessage,
  openDurableHarness,
  parseToolResultMessageJson,
  submitAndWait,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";

export async function checkCheckpointsReopenAndSleepWake(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: checkpoint sleep (wake.active=false, no deadline), close/reopen, stale reject, approve & correct, post-settlement reopen",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-cp-");
      const dbPath = join(tempDir, "checkpoint.sqlite");
      let activeRunId = 0;
      let activeCheckpointId = 0;
      let approveRunId = 0;
      let approveCheckpointId = 0;
      let correctedReportCount = 0;
      let modelCalls = 0;

      const review = (info: unknown): { readonly prompt: string } | undefined => {
        const rec = assertRecord(info, "review info");
        const answer = typeof rec.answer === "string" ? rec.answer : "";
        if (answer.includes("DRAFT_NEEDS_REVIEW")) {
          return { prompt: "Please verify draft before settling" };
        }
        return undefined;
      };

      const makeResponses = (): readonly unknown[] =>
        createRoutedResponder((ctx) => {
          modelCalls += 1;
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);

          if (last?.role === "toolResult") {
            return makeTextMessage(helpers, "PARENT_CP_TOOL_ACK");
          }
          if (userText === "CORRECTION_PROMPT_FIX") {
            return makeTextMessage(helpers, "CORRECTED_FINAL_ANSWER");
          }
          if (userText === "CHECKPOINT_CHILD_TASK" || userText === "CHECKPOINT_APPROVE_TASK") {
            return makeTextMessage(helpers, "DRAFT_NEEDS_REVIEW");
          }
          if (userText.includes("CORRECTED_FINAL_ANSWER")) {
            correctedReportCount += 1;
            return makeTextMessage(helpers, "PARENT_GOT_CORRECTED");
          }
          if (userText === "START_CHECKPOINT_CHILD") {
            return makeToolCallMessage(helpers, [
              ["delegate", { task: "CHECKPOINT_CHILD_TASK", name: "cp-child" }, "del-cp"],
            ]);
          }
          if (userText === "START_APPROVE_CHILD") {
            return makeToolCallMessage(helpers, [
              [
                "delegate",
                { task: "CHECKPOINT_APPROVE_TASK", name: "cp-approve-child" },
                "del-cp-app",
              ],
            ]);
          }
          if (userText === "INSPECT_CP_RUN") {
            return makeToolCallMessage(helpers, [
              ["agent_runs", { action: "inspect", runId: activeRunId }, "insp-cp"],
            ]);
          }
          if (userText === "INSPECT_APPROVE_RUN") {
            return makeToolCallMessage(helpers, [
              ["agent_runs", { action: "inspect", runId: approveRunId }, "insp-app"],
            ]);
          }
          if (userText === "TRY_STALE_CP") {
            return makeToolCallMessage(helpers, [
              [
                "agent_runs",
                { action: "continue", runId: activeRunId, checkpointId: activeCheckpointId + 999 },
                "cont-stale",
              ],
            ]);
          }
          if (userText === "CORRECT_CP_NOW") {
            return makeToolCallMessage(helpers, [
              [
                "agent_runs",
                {
                  action: "continue",
                  runId: activeRunId,
                  checkpointId: activeCheckpointId,
                  prompt: "CORRECTION_PROMPT_FIX",
                },
                "cont-correct",
              ],
            ]);
          }
          if (userText === "APPROVE_CP_NOW") {
            return makeToolCallMessage(helpers, [
              [
                "agent_runs",
                { action: "continue", runId: approveRunId, checkpointId: approveCheckpointId },
                "cont-approve",
              ],
            ]);
          }
          return makeTextMessage(helpers, "PARENT_CP_ACK");
        });

      try {
        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { review },
          responses: makeResponses(),
        });
        try {
          await submitAndWait(host, opened1.root, "START_CHECKPOINT_CHILD");
          const entries = await allConversationEntries(host, opened1.root);
          const receipt = parseToolResultMessageJson(
            findToolResults(entries, "delegate")[0] ?? {},
            "cp delegate",
          );
          activeRunId = assertNumber(receipt.runId, "cp runId");

          await pollUntil(
            async () => {
              const wake = assertRecord(callMethod(opened1.harness, "wake"), "harness.wake()");
              return wake.active === false;
            },
            "checkpoint sleep wake().active === false",
            15_000,
          );
          const wakeBeforeClose = assertRecord(
            callMethod(opened1.harness, "wake"),
            "wake before close",
          );
          assert.equal(
            wakeBeforeClose.active,
            false,
            "sleeping checkpoint must have wake().active === false",
          );
          assert.equal(
            wakeBeforeClose.at,
            undefined,
            `sleeping solely on decision signal must have absent deadline, got at=${String(wakeBeforeClose.at)}`,
          );
        } finally {
          await opened1.close();
        }

        const callsBeforeReopen = modelCalls;
        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { review },
          responses: makeResponses(),
        });
        try {
          callMethod(opened2.harness, "resume");
          await waitForHarnessQuiet(host, opened2.harness, "reopened checkpoint sleep quiet");
          const wakeAfterReopen = assertRecord(
            callMethod(opened2.harness, "wake"),
            "wake after reopen",
          );
          assertSame(
            modelCalls,
            callsBeforeReopen,
            "reopening sleeping checkpoint must not invoke the model",
          );
          assert.equal(
            wakeAfterReopen.active,
            false,
            `reopened checkpoint sleep must stay inactive after resume; wake=${JSON.stringify(wakeAfterReopen)}`,
          );
          assert.equal(
            wakeAfterReopen.at,
            undefined,
            "reopened checkpoint sleep must have no timer deadline",
          );

          await submitAndWait(host, opened2.root, "INSPECT_CP_RUN");
          const inspectEntries = await allConversationEntries(host, opened2.root);
          const inspected = parseToolResultMessageJson(
            findToolResults(inspectEntries, "agent_runs").at(-1) ?? {},
            "inspect checkpoint",
          );
          const checkpoint = assertRecord(inspected.checkpoint, "inspected.checkpoint");
          activeCheckpointId = assertNumber(checkpoint.checkpointId, "checkpoint.checkpointId");

          await submitAndWait(host, opened2.root, "TRY_STALE_CP");
          const staleEntries = await allConversationEntries(host, opened2.root);
          const staleMsg = findToolResults(staleEntries, "agent_runs").at(-1) ?? {};
          assert.equal(
            assertBoolean(staleMsg.isError, "stale checkpoint isError"),
            true,
            "stale checkpointId must be explicitly rejected",
          );

          await submitAndWait(host, opened2.root, "CORRECT_CP_NOW");
          await waitForHarnessQuiet(host, opened2.harness, "corrected checkpoint child quiet");
          await pollUntil(
            async () => correctedReportCount >= 1,
            "parent report after correction",
            15_000,
          );
          assert.equal(
            correctedReportCount,
            1,
            "parent must receive exactly one report after correction",
          );

          await submitAndWait(host, opened2.root, "START_APPROVE_CHILD");
          const appEntries = await allConversationEntries(host, opened2.root);
          const appReceipt = parseToolResultMessageJson(
            findToolResults(appEntries, "delegate").at(-1) ?? {},
            "approve delegate",
          );
          approveRunId = assertNumber(appReceipt.runId, "approveRunId");
          await pollUntil(
            async () => assertRecord(callMethod(opened2.harness, "wake"), "wake").active === false,
            "approve checkpoint sleep",
            15_000,
          );
          await submitAndWait(host, opened2.root, "INSPECT_APPROVE_RUN");
          const appInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect approve checkpoint",
          );
          approveCheckpointId = assertNumber(
            assertRecord(appInspect.checkpoint, "approve checkpoint").checkpointId,
            "approve checkpointId",
          );
          await submitAndWait(host, opened2.root, "APPROVE_CP_NOW");
          await waitForHarnessQuiet(host, opened2.harness, "approved checkpoint child quiet");
          await submitAndWait(host, opened2.root, "INSPECT_APPROVE_RUN");
          const approvedFinal = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect approved run after settlement",
          );
          assert.equal(
            approvedFinal.status,
            "answered",
            `approved checkpoint run must settle as answered, got ${String(approvedFinal.status)}`,
          );
          assert.ok(
            assertString(approvedFinal.text, "approved final text").includes("DRAFT_NEEDS_REVIEW"),
            "approved checkpoint run must preserve its approved answer",
          );
        } finally {
          await opened2.close();
        }

        const opened3 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { review },
          responses: makeResponses(),
        });
        try {
          callMethod(opened3.harness, "resume");
          await waitForHarnessQuiet(host, opened3.harness, "post-settlement reopen quiet");
          assert.equal(
            correctedReportCount,
            1,
            "reopen after settlement must not emit duplicate parent report",
          );
          await submitAndWait(host, opened3.root, "INSPECT_CP_RUN");
          const finalInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened3.root), "agent_runs").at(
              -1,
            ) ?? {},
            "post-reopen inspect",
          );
          assert.equal(finalInspect.status, "answered");
          const text = assertString(finalInspect.text, "post-reopen inspect text");
          assert.ok(
            text.includes("CORRECTED_FINAL_ANSWER"),
            `expected corrected answer in ${text}`,
          );
          return `checkpointId=${activeCheckpointId} survived reopen, rejected stale, approved & corrected`;
        } finally {
          await opened3.close();
        }
      } finally {
        if (!keepTemp) {
          removeTempDir(tempDir);
        }
      }
    },
  );
}

function extractIntercomMembers(parsed: Record<string, unknown>): readonly unknown[] {
  for (const key of ["members", "peers", "sessions", "conversations"]) {
    const candidate = parsed[key];
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  assert.fail(
    `intercom list JSON must expose a structured members/peers array, got keys: ${Object.keys(parsed).join(", ")}`,
  );
}

interface StopIntercomState {
  parentConvId: number;
  stopRunId: number;
  stopChildModelCalls: number;
  idleChildConvId: number;
  wokenRunId: number;
  childSentIntercomToParent: boolean;
  parentReceivedChildIntercom: boolean;
}

function buildStopIntercomResponses(
  helpers: ReturnType<typeof getFauxHelpers>,
  state: StopIntercomState,
): readonly unknown[] {
  return createRoutedResponder((ctx) => {
    const last = lastNonSystemMessage(ctx);
    const userText = latestUserText(ctx);

    if (userText.includes("INTERCOM_WAKE_PING_99")) {
      if (last?.role === "toolResult" && last.toolName === "intercom") {
        assert.notEqual(
          last.isError,
          true,
          `child intercom send to parent failed: ${JSON.stringify(last)}`,
        );
        state.childSentIntercomToParent = true;
        return makeTextMessage(helpers, "INTERCOM_WOKEN_REPLY_99");
      }
      return makeToolCallMessage(helpers, [
        [
          "intercom",
          { action: "send", to: state.parentConvId, message: "CHILD_TO_PARENT_GROUP_MSG_99" },
          "ic-child-reply",
        ],
      ]);
    }
    if (userText.includes("CHILD_TO_PARENT_GROUP_MSG_99")) {
      state.parentReceivedChildIntercom = true;
      return makeTextMessage(helpers, "PARENT_ACK_CHILD_INTERCOM_99");
    }
    if (last?.role === "toolResult") {
      return makeTextMessage(helpers, "PARENT_STOP_IC_TOOL_ACK");
    }
    if (userText === "STOP_BEFORE_DISPATCH_TASK") {
      state.stopChildModelCalls += 1;
      return makeTextMessage(helpers, "SHOULD_NEVER_RUN");
    }
    if (userText === "IDLE_CHILD_INIT") {
      return makeTextMessage(helpers, "IDLE_CHILD_READY");
    }
    const parentTools: Readonly<
      Record<string, readonly [string, Record<string, unknown>, string]>
    > = {
      LAUNCH_STOP_CHILD: [
        "delegate",
        { task: "STOP_BEFORE_DISPATCH_TASK", name: "stop-before-dispatch" },
        "del-stop",
      ],
      ISSUE_STOP: ["agent_runs", { action: "stop", runId: state.stopRunId }, "act-stop"],
      INSPECT_STOPPED_RUN: [
        "agent_runs",
        { action: "inspect", runId: state.stopRunId },
        "insp-stop",
      ],
      LAUNCH_IDLE_CHILD: ["delegate", { task: "IDLE_CHILD_INIT", name: "ic-child" }, "del-ic"],
      INTERCOM_LIST_GROUP: ["intercom", { action: "list" }, "ic-list"],
      SEND_INTERCOM_WAKE: [
        "intercom",
        { action: "send", to: state.idleChildConvId, message: "INTERCOM_WAKE_PING_99" },
        "ic-send",
      ],
      LIST_AFTER_WAKE: ["agent_runs", { action: "list" }, "list-ic"],
      INSPECT_WOKEN_RUN: [
        "agent_runs",
        { action: "inspect", runId: state.wokenRunId },
        "insp-woken",
      ],
    };
    const toolCall = parentTools[userText];
    if (toolCall !== undefined) {
      return makeToolCallMessage(helpers, [toolCall]);
    }
    return makeTextMessage(helpers, "PARENT_STOP_IC_ACK");
  });
}

export async function checkStopNoResurrectionAndIntercomWake(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: stop before dispatch (0 child calls & 0 child entries, aborted across reopen) & intercom group routing + idle wake",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-stop-");
      const dbPath = join(tempDir, "stop-ic.sqlite");
      const state: StopIntercomState = {
        parentConvId: 0,
        stopRunId: 0,
        stopChildModelCalls: 0,
        idleChildConvId: 0,
        wokenRunId: 0,
        childSentIntercomToParent: false,
        parentReceivedChildIntercom: false,
      };
      let parentConvId: number | undefined;
      let stopChildConvId: number | undefined;
      let reporterPendingSeen = false;
      let reporterDispatchGateSeen = false;
      let idleInitialRunId = 0;

      let reporterReadyResolver: (() => void) | undefined;
      const reporterPendingReady = new Promise<void>((resolve) => {
        reporterReadyResolver = resolve;
      });
      let dispatchGateResolver: (() => void) | undefined;
      const reporterDispatchGateReady = new Promise<void>((resolve) => {
        dispatchGateResolver = resolve;
      });
      const gateReleasers: (() => void)[] = [];
      const releaseAllGates = (): void => {
        while (gateReleasers.length > 0) {
          gateReleasers.pop()?.();
        }
      };

      const makeResponses = (): readonly unknown[] => buildStopIntercomResponses(helpers, state);

      try {
        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
          // Gate fitchmultz.subagents.reporter BEFORE its dispatch phase runs (0 child UserEntry/AssistantEntry rows & 0 model calls).
          beforeReporterPhase: async (_task, runtime) => {
            const signal = runtime.signal instanceof AbortSignal ? runtime.signal : undefined;
            reporterDispatchGateSeen = true;
            dispatchGateResolver?.();
            if (signal?.aborted === true) {
              return;
            }
            await new Promise<void>((resolve) => {
              const done = (): void => {
                if (signal !== undefined) {
                  signal.removeEventListener("abort", done);
                }
                resolve();
              };
              if (signal !== undefined) {
                signal.addEventListener("abort", done, { once: true });
              }
              gateReleasers.push(done);
            });
          },
          onCommit: (batches) => {
            if (parentConvId === undefined) {
              return;
            }
            const writes = flattenStorageWrites(batches);
            if (stopChildConvId === undefined) {
              const childCreate = writes.find(
                (write) =>
                  write.type === "conversation" &&
                  isRecord(write.value) &&
                  typeof write.value.id === "number" &&
                  write.value.id !== parentConvId,
              );
              if (
                childCreate !== undefined &&
                isRecord(childCreate.value) &&
                typeof childCreate.value.id === "number"
              ) {
                stopChildConvId = childCreate.value.id;
              }
            }
            if (!reporterPendingSeen) {
              const pendingReporter = writes.find(
                (write) =>
                  write.type === "task" &&
                  isRecord(write.value) &&
                  write.value.kind === "fitchmultz.subagents.reporter" &&
                  isRecord(write.value.state) &&
                  write.value.state.status === "pending",
              );
              if (pendingReporter !== undefined) {
                reporterPendingSeen = true;
                reporterReadyResolver?.();
              }
            }
          },
        });
        parentConvId = assertNumber(getProp(opened1.root, "id"), "opened1.root.id");
        state.parentConvId = parentConvId;
        try {
          await submitAndWait(host, opened1.root, "LAUNCH_STOP_CHILD");
          const entries = await allConversationEntries(host, opened1.root);
          const stopReceipt = parseToolResultMessageJson(
            findToolResults(entries, "delegate")[0] ?? {},
            "stop delegate",
          );
          state.stopRunId = assertNumber(stopReceipt.runId, "stopRunId");
          stopChildConvId = assertNumber(stopReceipt.conversationId, "stopChildConvId");

          await Promise.race([
            Promise.all([reporterPendingReady, reporterDispatchGateReady]),
            new Promise<never>((_resolve, reject) => {
              setTimeout(
                () =>
                  reject(
                    new Error(
                      `pre-dispatch stop gates not reached (reporterPending=${String(reporterPendingSeen)}, reporterDispatchGate=${String(reporterDispatchGateSeen)})`,
                    ),
                  ),
                10_000,
              );
            }),
          ]);

          // Stop via the extension's actual agent_runs { action: "stop" } tool BEFORE reporter dispatches child work.
          await submitAndWait(host, opened1.root, "ISSUE_STOP");
          const stopToolMsg = findToolResults(
            await allConversationEntries(host, opened1.root),
            "agent_runs",
          ).at(-1);
          assert.notEqual(
            assertRecord(stopToolMsg, "agent_runs stop result").isError,
            true,
            `agent_runs stop failed: ${JSON.stringify(stopToolMsg)}`,
          );
          releaseAllGates();
          await waitForHarnessQuiet(host, opened1.harness, "stopped child quiet before close");
          assert.equal(
            state.stopChildModelCalls,
            0,
            `stop-before-dispatch child must have 0 model invocations before close, got ${state.stopChildModelCalls}`,
          );
        } finally {
          releaseAllGates();
          await opened1.close();
        }

        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
        });
        try {
          callMethod(opened2.harness, "resume");
          await waitForHarnessQuiet(host, opened2.harness, "reopened stopped child quiet");
          assert.equal(
            state.stopChildModelCalls,
            0,
            `stopped child must stay at 0 model invocations after reopen, got ${state.stopChildModelCalls}`,
          );
          const stoppedChildConv = await callAsyncMethod(
            opened2.harness,
            "conversation",
            stopChildConvId,
            host.backgroundContext,
          );
          if (stoppedChildConv !== undefined) {
            const childEntries = await allConversationEntries(host, stoppedChildConv);
            const childUserOrAssistant = childEntries.filter(
              (entry) => entry.kind === "pi.user" || entry.kind === "pi.assistant",
            );
            assert.equal(
              childUserOrAssistant.length,
              0,
              `stopped-before-dispatch child must have 0 UserEntry/AssistantEntry rows, got ${JSON.stringify(childUserOrAssistant)}`,
            );
          }

          await submitAndWait(host, opened2.root, "INSPECT_STOPPED_RUN");
          const stoppedInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect stopped run after reopen",
          );
          assert.equal(
            stoppedInspect.status,
            "aborted",
            `expected stopped run status "aborted" after reopen, got ${String(stoppedInspect.status)}`,
          );

          // Intercom group membership (structured match on BOTH name and conversationId) + bidirectional group routing + idle wake.
          await submitAndWait(host, opened2.root, "LAUNCH_IDLE_CHILD");
          await waitForHarnessQuiet(host, opened2.harness, "idle child quiet");
          const entriesAfterIdle = await allConversationEntries(host, opened2.root);
          const icDelegate = parseToolResultMessageJson(
            findToolResults(entriesAfterIdle, "delegate").at(-1) ?? {},
            "idle child delegate",
          );
          idleInitialRunId = assertNumber(icDelegate.runId, "idleInitialRunId");
          state.idleChildConvId = assertNumber(icDelegate.conversationId, "idleChildConvId");

          await submitAndWait(host, opened2.root, "INTERCOM_LIST_GROUP");
          const groupEntries = await allConversationEntries(host, opened2.root);
          const groupListJson = parseToolResultMessageJson(
            findToolResults(groupEntries, "intercom").at(-1) ?? {},
            "intercom list group",
          );
          const groupMembers = extractIntercomMembers(groupListJson);
          const matchedMember = groupMembers.find(
            (member) =>
              isRecord(member) &&
              member.name === "ic-child" &&
              (member.conversationId === state.idleChildConvId ||
                member.id === state.idleChildConvId),
          );
          assertRecord(
            matchedMember,
            `intercom list must include member matching BOTH name="ic-child" and conversationId=${state.idleChildConvId}; got ${JSON.stringify(groupMembers)}`,
          );

          await submitAndWait(host, opened2.root, "SEND_INTERCOM_WAKE");
          await waitForHarnessQuiet(host, opened2.harness, "intercom woken child quiet");
          assert.equal(
            state.childSentIntercomToParent,
            true,
            "woken child must successfully send an intercom group message to parent",
          );
          assert.equal(
            state.parentReceivedChildIntercom,
            true,
            "parent must receive child-to-parent intercom group message",
          );

          await submitAndWait(host, opened2.root, "LIST_AFTER_WAKE");
          const listJson = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "list after wake",
          );
          const runs = assertArray(listJson.runs, "runs after wake");
          const wokenRun = runs.find(
            (r) =>
              isRecord(r) &&
              r.conversationId === state.idleChildConvId &&
              r.runId !== idleInitialRunId &&
              r.predecessor === idleInitialRunId,
          );
          const wokenRec = assertRecord(
            wokenRun,
            `expected new tracked run on child conversation ${state.idleChildConvId} with predecessor=${idleInitialRunId} after intercom wake`,
          );
          state.wokenRunId = assertNumber(wokenRec.runId, "wokenRunId");

          await submitAndWait(host, opened2.root, "INSPECT_WOKEN_RUN");
          const wokenInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect woken run",
          );
          assert.equal(wokenInspect.status, "answered");
          assert.ok(
            assertString(wokenInspect.text, "woken run text").includes("INTERCOM_WOKEN_REPLY_99"),
            `expected woken run answer to include INTERCOM_WOKEN_REPLY_99, got ${String(wokenInspect.text)}`,
          );
          return `stopped run ${state.stopRunId} via agent_runs stop before dispatch (0 calls, 0 child entries); intercom group verified & woke conv ${state.idleChildConvId} -> run ${state.wokenRunId}`;
        } finally {
          await opened2.close();
        }
      } finally {
        releaseAllGates();
        if (!keepTemp) {
          removeTempDir(tempDir);
        }
      }
    },
  );
}

export async function checkExternalTransportCrashReplaySafety(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: external transport crash-replay after receiver delivery (receiverEffectCount stays 1, no blind resend)",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-ext-");
      const dbPath = join(tempDir, "ext-crash.sqlite");
      let receiverEffectCount = 0;
      const seenOperationIds: number[] = [];

      let acceptedResolver: (() => void) | undefined;
      const deliveryAccepted = new Promise<void>((resolve) => {
        acceptedResolver = resolve;
      });

      const makeTransport = (crashMidFlight: boolean) => ({
        send: async (req: unknown, sendCtx: unknown) => {
          const rec = assertRecord(req, "externalTransport.send req");
          const opId = assertNumber(rec.operationId, "externalTransport operationId");
          receiverEffectCount += 1;
          seenOperationIds.push(opId);
          if (crashMidFlight) {
            acceptedResolver?.();
            const rawSignal = getProp(sendCtx, "abortSignal") ?? getProp(sendCtx, "signal");
            assert.ok(
              rawSignal instanceof AbortSignal,
              "externalTransport.send context must provide an AbortSignal",
            );
            if (rawSignal.aborted) {
              throw new Error("CRASH_AFTER_DELIVERY");
            }
            await new Promise((_resolve, reject) => {
              rawSignal.addEventListener("abort", () => reject(new Error("CRASH_AFTER_DELIVERY")), {
                once: true,
              });
            });
          }
          return { delivered: true, operationId: opId, to: rec.to };
        },
      });

      const makeResponses = (): readonly unknown[] =>
        createRoutedResponder((ctx) => {
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);
          if (last?.role === "toolResult") {
            return makeTextMessage(helpers, "EXTERNAL_SEND_DONE");
          }
          if (userText === "SEND_EXTERNAL_MSG") {
            return makeToolCallMessage(helpers, [
              [
                "intercom",
                {
                  action: "send",
                  external: true,
                  to: "remote-peer-1",
                  message: "HELLO_EXTERNAL",
                },
                "ext-send-1",
              ],
            ]);
          }
          return makeTextMessage(helpers, "EXTERNAL_IDLE");
        });

      try {
        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { externalTransport: makeTransport(true) },
          responses: makeResponses(),
        });
        try {
          await callAsyncMethod(
            opened1.root,
            "submit",
            { type: "input", content: "SEND_EXTERNAL_MSG" },
            host.backgroundContext,
          );
          await deliveryAccepted;
          assert.equal(
            receiverEffectCount,
            1,
            "receiver must have accepted delivery once before crash",
          );
          await opened1.close();
        } finally {
          await opened1.close();
        }

        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { externalTransport: makeTransport(false) },
          responses: makeResponses(),
        });
        try {
          callMethod(opened2.harness, "resume");
          await waitForHarnessQuiet(host, opened2.harness, "reopened external transport quiet");
          assert.equal(
            receiverEffectCount,
            1,
            `externalTransport.send must NOT blindly resend on crash-replay; receiverEffectCount=${receiverEffectCount}`,
          );
          const entries = await allConversationEntries(host, opened2.root);
          const extResults = findToolResults(entries, "intercom");
          assert.equal(extResults.length, 1, "expected 1 replayed external intercom result");
          const receipt = parseToolResultMessageJson(
            extResults[0] ?? {},
            "replayed external intercom receipt",
          );
          assert.equal(
            receipt.status,
            "uncertain",
            `expected status:"uncertain" after interrupted external send, got ${JSON.stringify(receipt)}`,
          );
          return `receiverEffectCount=${receiverEffectCount}, status=uncertain (opId=${String(seenOperationIds[0] ?? "")})`;
        } finally {
          await opened2.close();
        }
      } finally {
        if (!keepTemp) {
          removeTempDir(tempDir);
        }
      }
    },
  );
}
