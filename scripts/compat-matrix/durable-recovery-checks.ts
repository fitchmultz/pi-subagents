import assert from "node:assert/strict";
import { join } from "node:path";
import { isRecord } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertBoolean,
  assertNumber,
  assertRecord,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  createShortTempDir,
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
      let activeCheckpointId = "";
      let approveRunId = 0;
      let approveCheckpointId = "";
      let correctedReportCount = 0;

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
                { action: "continue", runId: activeRunId, checkpointId: "stale-invalid-cp" },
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

        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          extensionOptions: { review },
          responses: makeResponses(),
        });
        try {
          const wakeAfterReopen = assertRecord(
            callMethod(opened2.harness, "wake"),
            "wake after reopen",
          );
          assert.equal(
            wakeAfterReopen.active,
            false,
            "reopened checkpoint sleep must stay inactive",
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
          activeCheckpointId = assertString(checkpoint.checkpointId, "checkpoint.checkpointId");

          await submitAndWait(host, opened2.root, "TRY_STALE_CP");
          const staleEntries = await allConversationEntries(host, opened2.root);
          const staleMsg = findToolResults(staleEntries, "agent_runs").at(-1) ?? {};
          assert.equal(
            assertBoolean(staleMsg.isError, "stale checkpoint isError"),
            true,
            "stale checkpointId must be explicitly rejected",
          );

          await submitAndWait(host, opened2.root, "CORRECT_CP_NOW");
          await callAsyncMethod(opened2.harness, "waitForIdle", host.backgroundContext);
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
          approveCheckpointId = assertString(
            assertRecord(appInspect.checkpoint, "approve checkpoint").checkpointId,
            "approve checkpointId",
          );
          await submitAndWait(host, opened2.root, "APPROVE_CP_NOW");
          await callAsyncMethod(opened2.harness, "waitForIdle", host.backgroundContext);
          await submitAndWait(host, opened2.root, "INSPECT_APPROVE_RUN");
          const approvedFinal = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect approved run after settlement",
          );
          assert.equal(
            approvedFinal.status,
            "completed",
            `approved checkpoint run must settle as completed, got ${String(approvedFinal.status)}`,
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
          await callAsyncMethod(opened3.harness, "waitForIdle", host.backgroundContext);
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
          assert.equal(finalInspect.status, "completed");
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

export async function checkStopNoResurrectionAndIntercomWake(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: stop before dispatch (0 child model calls, aborted across reopen) & intercom group list + idle wake",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-stop-");
      const dbPath = join(tempDir, "stop-ic.sqlite");
      let stopRunId = 0;
      let stopChildConvId: number | undefined;
      let reporterTaskId: number | undefined;
      let stopChildModelCalls = 0;
      let idleInitialRunId = 0;
      let idleChildConvId = 0;
      let wokenRunId = 0;

      // Intercept the structured fitchmultz.subagents.reporter pending task write and crash before it can dispatch.
      let stopDispatchedResolver: (() => void) | undefined;
      const stopChildReadyToAbort = new Promise<void>((resolve) => {
        stopDispatchedResolver = resolve;
      });

      const makeResponses = (): readonly unknown[] =>
        createRoutedResponder((ctx) => {
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);

          if (last?.role === "toolResult") {
            return makeTextMessage(helpers, "PARENT_STOP_IC_TOOL_ACK");
          }
          if (userText === "STOP_BEFORE_DISPATCH_TASK") {
            stopChildModelCalls += 1;
            return makeTextMessage(helpers, "SHOULD_NEVER_RUN");
          }
          if (userText.includes("INTERCOM_WAKE_PING_99")) {
            return makeTextMessage(helpers, "INTERCOM_WOKEN_REPLY_99");
          }
          if (userText === "IDLE_CHILD_INIT") {
            return makeTextMessage(helpers, "IDLE_CHILD_READY");
          }
          if (userText === "LAUNCH_STOP_CHILD") {
            return makeToolCallMessage(helpers, [
              [
                "delegate",
                { task: "STOP_BEFORE_DISPATCH_TASK", name: "stop-before-dispatch" },
                "del-stop",
              ],
            ]);
          }
          if (userText === "LIST_STOPPED_RUNS") {
            return makeToolCallMessage(helpers, [["agent_runs", { action: "list" }, "list-stop"]]);
          }
          if (userText === "INSPECT_STOPPED_RUN") {
            return makeToolCallMessage(helpers, [
              ["agent_runs", { action: "inspect", runId: stopRunId }, "insp-stop"],
            ]);
          }
          if (userText === "LAUNCH_IDLE_CHILD") {
            return makeToolCallMessage(helpers, [
              ["delegate", { task: "IDLE_CHILD_INIT", name: "ic-child" }, "del-ic"],
            ]);
          }
          if (userText === "INTERCOM_LIST_GROUP") {
            return makeToolCallMessage(helpers, [["intercom", { action: "list" }, "ic-list"]]);
          }
          if (userText === "SEND_INTERCOM_WAKE") {
            return makeToolCallMessage(helpers, [
              [
                "intercom",
                { action: "send", to: idleChildConvId, message: "INTERCOM_WAKE_PING_99" },
                "ic-send",
              ],
            ]);
          }
          if (userText === "LIST_AFTER_WAKE") {
            return makeToolCallMessage(helpers, [["agent_runs", { action: "list" }, "list-ic"]]);
          }
          if (userText === "INSPECT_WOKEN_RUN") {
            return makeToolCallMessage(helpers, [
              ["agent_runs", { action: "inspect", runId: wokenRunId }, "insp-woken"],
            ]);
          }
          return makeTextMessage(helpers, "PARENT_STOP_IC_ACK");
        });

      try {
        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
          beforeCommit: (batches) => {
            if (reporterTaskId === undefined) {
              return;
            }
            const writes = flattenStorageWrites(batches);
            const dispatchesChild = writes.some(
              (write) =>
                write.type === "task" &&
                isRecord(write.value) &&
                isRecord(write.value.state) &&
                write.value.state.status === "running" &&
                (write.value.id === reporterTaskId ||
                  write.value.kind === "fitchmultz.subagents.reporter" ||
                  (stopChildConvId !== undefined &&
                    write.value.conversationId === stopChildConvId)),
            );
            if (dispatchesChild) {
              throw new Error("INJECTED_CRASH_BEFORE_REPORTER_DISPATCH");
            }
          },
          onCommit: (batches) => {
            const writes = flattenStorageWrites(batches);
            if (stopChildConvId === undefined) {
              const childCreate = writes.find(
                (write) =>
                  write.type === "conversation" &&
                  isRecord(write.value) &&
                  typeof write.value.id === "number" &&
                  write.value.id !== 0,
              );
              if (
                childCreate !== undefined &&
                isRecord(childCreate.value) &&
                typeof childCreate.value.id === "number"
              ) {
                stopChildConvId = childCreate.value.id;
              }
            }
            if (reporterTaskId === undefined) {
              const pendingReporter = writes.find(
                (write) =>
                  write.type === "task" &&
                  isRecord(write.value) &&
                  write.value.kind === "fitchmultz.subagents.reporter" &&
                  isRecord(write.value.state) &&
                  write.value.state.status === "pending" &&
                  typeof write.value.id === "number",
              );
              if (
                pendingReporter !== undefined &&
                isRecord(pendingReporter.value) &&
                typeof pendingReporter.value.id === "number"
              ) {
                reporterTaskId = pendingReporter.value.id;
                stopDispatchedResolver?.();
              }
            }
          },
        });
        try {
          await submitAndWait(host, opened1.root, "LAUNCH_STOP_CHILD").catch(() => undefined);
          await Promise.race([
            stopChildReadyToAbort,
            new Promise<never>((_resolve, reject) => {
              setTimeout(
                () =>
                  reject(
                    new Error(
                      "fitchmultz.subagents.reporter pending task write was never intercepted before dispatch",
                    ),
                  ),
                10_000,
              );
            }),
          ]);
          assert.equal(
            stopChildModelCalls,
            0,
            `stop-before-dispatch child must have 0 model invocations before close, got ${stopChildModelCalls}`,
          );
        } finally {
          await opened1.close();
        }

        const pendingTaskId = assertNumber(
          reporterTaskId,
          "captured fitchmultz.subagents.reporter taskId",
        );

        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
        });
        try {
          // Abort the pending reporter task BEFORE resume() so it never enters run mode or invokes the child model.
          await callAsyncMethod(
            opened2.harness,
            "abortTask",
            pendingTaskId,
            host.backgroundContext,
          );
          callMethod(opened2.harness, "resume");
          await callAsyncMethod(opened2.harness, "waitForIdle", host.backgroundContext);
          assert.equal(
            stopChildModelCalls,
            0,
            `stopped child must stay at 0 model invocations after abort + resume, got ${stopChildModelCalls}`,
          );
          await submitAndWait(host, opened2.root, "LIST_STOPPED_RUNS");
          const listStopped = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened2.root), "agent_runs").at(
              -1,
            ) ?? {},
            "list stopped runs",
          );
          const stoppedRun = assertArray(listStopped.runs, "stopped runs list").find(
            (r) => isRecord(r) && r.name === "stop-before-dispatch",
          );
          const stoppedRec = assertRecord(stoppedRun, "stop-before-dispatch run entry");
          stopRunId = assertNumber(stoppedRec.runId, "stopRunId");
          assert.equal(
            stoppedRec.status,
            "aborted",
            `expected stopped run status "aborted" after stop before dispatch, got ${String(stoppedRec.status)}`,
          );
        } finally {
          await opened2.close();
        }

        const opened3 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
        });
        try {
          callMethod(opened3.harness, "resume");
          await callAsyncMethod(opened3.harness, "waitForIdle", host.backgroundContext);
          assert.equal(
            stopChildModelCalls,
            0,
            `stopped child must stay at 0 model invocations after reopen, got ${stopChildModelCalls}`,
          );
          await submitAndWait(host, opened3.root, "INSPECT_STOPPED_RUN");
          const stoppedInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened3.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect stopped run after reopen",
          );
          assert.equal(
            stoppedInspect.status,
            "aborted",
            `expected stopped run status "aborted" after reopen, got ${String(stoppedInspect.status)}`,
          );

          // Intercom group membership + idle child wake creating a successor tracked run on the exact child conversation!
          await submitAndWait(host, opened3.root, "LAUNCH_IDLE_CHILD");
          await callAsyncMethod(opened3.harness, "waitForIdle", host.backgroundContext);
          const entriesAfterIdle = await allConversationEntries(host, opened3.root);
          const icDelegate = parseToolResultMessageJson(
            findToolResults(entriesAfterIdle, "delegate").at(-1) ?? {},
            "idle child delegate",
          );
          idleInitialRunId = assertNumber(icDelegate.runId, "idleInitialRunId");
          idleChildConvId = assertNumber(icDelegate.conversationId, "idleChildConvId");

          await submitAndWait(host, opened3.root, "INTERCOM_LIST_GROUP");
          const groupEntries = await allConversationEntries(host, opened3.root);
          const groupListResult = findToolResults(groupEntries, "intercom").at(-1) ?? {};
          const groupListText = JSON.stringify(groupListResult);
          assert.ok(
            groupListText.includes("ic-child") || groupListText.includes(String(idleChildConvId)),
            `intercom list must include group member ic-child (${idleChildConvId}): ${groupListText}`,
          );

          await submitAndWait(host, opened3.root, "SEND_INTERCOM_WAKE");
          await callAsyncMethod(opened3.harness, "waitForIdle", host.backgroundContext);
          await submitAndWait(host, opened3.root, "LIST_AFTER_WAKE");
          const listJson = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened3.root), "agent_runs").at(
              -1,
            ) ?? {},
            "list after wake",
          );
          const runs = assertArray(listJson.runs, "runs after wake");
          const wokenRun = runs.find(
            (r) =>
              isRecord(r) &&
              r.conversationId === idleChildConvId &&
              r.runId !== idleInitialRunId &&
              r.predecessor === idleInitialRunId,
          );
          const wokenRec = assertRecord(
            wokenRun,
            `expected new tracked run on child conversation ${idleChildConvId} with predecessor=${idleInitialRunId} after intercom wake`,
          );
          wokenRunId = assertNumber(wokenRec.runId, "wokenRunId");

          await submitAndWait(host, opened3.root, "INSPECT_WOKEN_RUN");
          const wokenInspect = parseToolResultMessageJson(
            findToolResults(await allConversationEntries(host, opened3.root), "agent_runs").at(
              -1,
            ) ?? {},
            "inspect woken run",
          );
          assert.equal(wokenInspect.status, "completed");
          assert.ok(
            assertString(wokenInspect.text, "woken run text").includes("INTERCOM_WOKEN_REPLY_99"),
            `expected woken run answer to include INTERCOM_WOKEN_REPLY_99, got ${String(wokenInspect.text)}`,
          );
          return `stopped run ${stopRunId} stayed aborted with 0 calls; intercom woke conv ${idleChildConvId} -> run ${wokenRunId}`;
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
      const seenOperationIds: string[] = [];

      let acceptedResolver: (() => void) | undefined;
      const deliveryAccepted = new Promise<void>((resolve) => {
        acceptedResolver = resolve;
      });

      const makeTransport = (crashMidFlight: boolean) => ({
        send: async (req: unknown, sendCtx: unknown) => {
          const rec = assertRecord(req, "externalTransport.send req");
          const opId = assertString(rec.operationId, "externalTransport operationId");
          receiverEffectCount += 1;
          seenOperationIds.push(opId);
          if (crashMidFlight) {
            acceptedResolver?.();
            const signal = isRecord(sendCtx) ? sendCtx.signal : undefined;
            await new Promise((_resolve, reject) => {
              if (signal instanceof AbortSignal) {
                signal.addEventListener("abort", () => reject(new Error("CRASH_AFTER_DELIVERY")), {
                  once: true,
                });
              }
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
          await callAsyncMethod(opened2.harness, "waitForIdle", host.backgroundContext);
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
          return `receiverEffectCount=${receiverEffectCount}, status=uncertain (opId=${seenOperationIds[0] ?? ""})`;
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
