import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, isRecord } from "../../src/shared/unknown.ts";
import {
  assertArray,
  assertNumber,
  assertRecord,
  assertSame,
  assertString,
  callAsyncMethod,
  callMethod,
  type CellCheckResult,
  type CellId,
  type CellReport,
  createShortTempDir,
  getProp,
  pollUntil,
  removeTempDir,
  runCheck,
  writeReportFile,
} from "./common.ts";
import {
  actorInputText,
  allConversationEntries,
  allUserText,
  assertStoredActorInput,
  createRoutedResponder,
  type DurableHost,
  findTerminalToolTaskId,
  findToolResults,
  flattenStorageWrites,
  getFauxHelpers,
  hasChildAssistantAnswerWrite,
  hasChildConversationCreate,
  hasParentSubmissionWrite,
  lastNonSystemMessage,
  latestUserText,
  loadDurableHost,
  makeTextMessage,
  makeToolCallMessage,
  messageText,
  openDurableHarness,
  parseToolResultMessageJson,
  storedUserMessage,
  submitAndWait,
  waitForHarnessQuiet,
} from "./durable-helpers.ts";
import {
  checkExternalTransportCrashReplaySafety,
  checkStopNoResurrectionAndIntercomWake,
} from "./durable-recovery-checks.ts";
import { checkExternalBatchIntercom } from "./durable-intercom-checks.ts";
import { checkNestedIntercomReceipts } from "./durable-nested-intercom-checks.ts";
import { checkReviewGuidance } from "./durable-review-checks.ts";

async function checkDelegationForkAndCompletion(
  host: DurableHost,
  checks: CellCheckResult[],
): Promise<void> {
  await runCheck(
    checks,
    "durable: delegate tool call, fork isolation, transcript & single notice",
    async () => {
      const helpers = getFauxHelpers(host);
      let completionNotices = 0;
      let parentId: number;
      const responses = createRoutedResponder((ctx) => {
        const last = lastNonSystemMessage(ctx);
        const lastRole = last?.["role"];
        const lastText = last === undefined ? "" : messageText(last);
        const userText = latestUserText(ctx);
        const allUsers = allUserText(ctx);

        if (lastRole === "toolResult") {
          return makeTextMessage(helpers, "PARENT_SAW_TOOL_RESULT");
        }
        if (userText === actorInputText(host, "CHILD_DETACHED_TASK", "parent", parentId)) {
          return makeTextMessage(helpers, "EXACT_CHILD_ANSWER_42");
        }
        if (userText === actorInputText(host, "CHILD_FORK_TASK", "parent", parentId)) {
          const sawSecret = allUsers.includes("PARENT_FORK_FACT_99");
          return makeTextMessage(helpers, sawSecret ? "FORK_ISOLATED_OK" : "FORK_MISSING_FACT");
        }
        if (lastText.includes("EXACT_CHILD_ANSWER_42") || lastText.includes("FORK_ISOLATED_OK")) {
          completionNotices += 1;
          return makeTextMessage(helpers, "PARENT_NOTIFIED_OK");
        }
        if (userText.includes("SEED_FORK")) {
          return makeTextMessage(helpers, "SEEDED_PARENT_FORK_FACT_99");
        }
        if (userText === "LAUNCH_DETACHED") {
          return makeToolCallMessage(helpers, [
            ["delegate", { task: "CHILD_DETACHED_TASK", name: "worker-alpha" }, "call-del-1"],
          ]);
        }
        if (userText === "LAUNCH_FORK") {
          return makeToolCallMessage(helpers, [
            [
              "delegate",
              { task: "CHILD_FORK_TASK", name: "worker-fork", context: "fork" },
              "call-fork-1",
            ],
          ]);
        }
        return makeTextMessage(helpers, "PARENT_DONE");
      });

      const opened = await openDurableHarness(host, { responses });
      try {
        parentId = assertNumber(getProp(opened.root, "id"), "parent conversation");
        await submitAndWait(host, opened.root, "SEED_FORK PARENT_FORK_FACT_99");
        await submitAndWait(host, opened.root, "LAUNCH_DETACHED");
        await waitForHarnessQuiet(host, opened.harness, "detached child & notice quiet");

        const entries = await allConversationEntries(host, opened.root);
        const delegateResults = findToolResults(entries, "delegate");
        assert.equal(delegateResults.length, 1, "expected 1 delegate tool result");
        const receipt = parseToolResultMessageJson(delegateResults[0] ?? {}, "delegate result");
        const childConvId = assertNumber(receipt["conversationId"], "delegate.conversationId");
        assertNumber(receipt["runId"], "delegate.runId");

        const childConv = await callAsyncMethod(
          opened.harness,
          "conversation",
          childConvId,
          host.backgroundContext,
        );
        assert.ok(childConv !== undefined, "child conversation must persist in Harness");
        const childEntries = await allConversationEntries(host, childConv);
        assertStoredActorInput(
          host,
          storedUserMessage(childEntries[0]),
          "CHILD_DETACHED_TASK",
          "parent",
          parentId,
        );
        assert.ok(
          childEntries.some(
            (entry) =>
              entry["kind"] === "pi.assistant" &&
              Array.isArray(entry["model"]) &&
              messageText(entry["model"][0]) === "EXACT_CHILD_ANSWER_42",
          ),
          "child transcript must contain exact answer",
        );

        await pollUntil(
          async () => completionNotices >= 1,
          "single parent completion notice",
          15_000,
        );
        await waitForHarnessQuiet(host, opened.harness, "worker-alpha quiet");
        assert.equal(
          completionNotices,
          1,
          "parent must receive exactly one completion notice for worker-alpha",
        );

        await submitAndWait(host, opened.root, "LAUNCH_FORK");
        await waitForHarnessQuiet(host, opened.harness, "fork child & notice quiet");
        await pollUntil(async () => completionNotices >= 2, "fork completion notice", 15_000);
        await waitForHarnessQuiet(host, opened.harness, "fork parent quiet");
        const parentAfterFork = await allConversationEntries(host, opened.root);
        assert.equal(
          parentAfterFork.some(
            (entry) =>
              entry["kind"] === "pi.user" && JSON.stringify(entry).includes("CHILD_FORK_TASK"),
          ),
          false,
          "child fork prompt must remain isolated from parent transcript",
        );
        assert.ok(
          parentAfterFork.some((entry) => JSON.stringify(entry).includes("FORK_ISOLATED_OK")),
          "fork child must have observed parent pre-fork fact and reported back",
        );
        return `runId=${String(receipt["runId"])}, notices=${completionNotices}`;
      } finally {
        await opened.close();
      }
    },
  );
}

function findRunInStructuredValue(
  value: unknown,
  targetName: string,
): { readonly runId: number; readonly conversationId?: number } | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRunInStructuredValue(item, targetName);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (value["name"] === targetName && typeof value["runId"] === "number") {
    return typeof value["conversationId"] === "number"
      ? { runId: value["runId"], conversationId: value["conversationId"] }
      : { runId: value["runId"] };
  }
  for (const nested of Object.values(value)) {
    const found = findRunInStructuredValue(nested, targetName);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function nonParentId(value: unknown, parentConversationId: number): number | undefined {
  return typeof value === "number" && value !== parentConversationId ? value : undefined;
}

function extractChildConvIdFromWrite(
  write: Record<string, unknown>,
  parentConversationId: number,
  targetName: string,
): number | undefined {
  if (write["type"] === "conversation" && isRecord(write["value"])) {
    return nonParentId(write["value"]["id"], parentConversationId);
  }
  if (
    write["type"] === "task" &&
    isRecord(write["value"]) &&
    write["value"]["kind"] === "fitchmultz.subagents.reporter" &&
    isRecord(write["value"]["input"])
  ) {
    return nonParentId(write["value"]["input"]["conversationId"], parentConversationId);
  }
  if (write["type"] === "document.create" || write["type"] === "document.change") {
    const found = findRunInStructuredValue(write["content"], targetName);
    return nonParentId(found?.conversationId, parentConversationId);
  }
  return undefined;
}

function extractCommittedChildConvId(
  batches: unknown,
  parentConversationId: number,
  targetName: string,
): number | undefined {
  for (const write of flattenStorageWrites(batches)) {
    const found = extractChildConvIdFromWrite(write, parentConversationId, targetName);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function extractCommittedRunId(batches: unknown, targetName: string): number | undefined {
  for (const write of flattenStorageWrites(batches)) {
    if (
      write["type"] === "task" &&
      isRecord(write["value"]) &&
      write["value"]["kind"] === "fitchmultz.subagents.reporter" &&
      isRecord(write["value"]["input"]) &&
      typeof write["value"]["input"]["runId"] === "number"
    ) {
      return write["value"]["input"]["runId"];
    }
    if (write["type"] === "document.create" || write["type"] === "document.change") {
      const found = findRunInStructuredValue(write["content"], targetName);
      if (found !== undefined) {
        return found.runId;
      }
    }
  }
  return undefined;
}

async function checkCallIdCollisionAndNativeReplay(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: identical provider callId -> 2 distinct children; real native task replay -> zero duplicates",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-cid-");
      const dbPath = join(tempDir, "cid-replay.sqlite");
      let parentId: number | undefined;

      const makeResponses = (): readonly unknown[] =>
        createRoutedResponder((ctx) => {
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);
          if (last?.["role"] === "toolResult") {
            return makeTextMessage(helpers, "PARENT_TOOL_ACK");
          }
          if (userText === actorInputText(host, "DUP_CALL_CHILD_A", "parent", parentId)) {
            return makeTextMessage(helpers, "CHILD_A_OK");
          }
          if (userText === actorInputText(host, "DUP_CALL_CHILD_B", "parent", parentId)) {
            return makeTextMessage(helpers, "CHILD_B_OK");
          }
          if (userText === "START_DUP_A") {
            return makeToolCallMessage(helpers, [
              [
                "delegate",
                { task: "DUP_CALL_CHILD_A", name: "dup-a" },
                "IDENTICAL_PROVIDER_CALL_ID",
              ],
            ]);
          }
          if (userText === "START_DUP_B") {
            return makeToolCallMessage(helpers, [
              [
                "delegate",
                { task: "DUP_CALL_CHILD_B", name: "dup-b" },
                "IDENTICAL_PROVIDER_CALL_ID",
              ],
            ]);
          }
          if (userText === "LIST_RUNS_CHECK") {
            return makeToolCallMessage(helpers, [["agent_runs", { action: "list" }, "list-1"]]);
          }
          return makeTextMessage(helpers, "PARENT_IDLE_ACK");
        });

      try {
        let sawChildCreateCommit = false;
        let interruptedDelegateTaskId: number | undefined;
        let preCloseDupAConvId: number | undefined;
        let preCloseDupARunId: number | undefined;
        let crashResolver: (() => void) | undefined;
        const crashSignal = new Promise<void>((resolve) => {
          crashResolver = resolve;
        });

        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
          beforeCommit: (batches) => {
            if (sawChildCreateCommit) {
              const terminalTaskId = findTerminalToolTaskId(batches);
              if (terminalTaskId !== undefined) {
                interruptedDelegateTaskId = terminalTaskId;
                crashResolver?.();
                throw new Error("SIMULATED_CRASH_BEFORE_DELEGATE_TOOL_TERMINAL");
              }
            }
          },
          onCommit: (batches) => {
            if (parentId === undefined) {
              return;
            }
            if (preCloseDupAConvId === undefined) {
              preCloseDupAConvId = extractCommittedChildConvId(batches, parentId, "dup-a");
            }
            if (preCloseDupARunId === undefined) {
              preCloseDupARunId = extractCommittedRunId(batches, "dup-a");
            }
            if (!sawChildCreateCommit && hasChildConversationCreate(batches, parentId)) {
              sawChildCreateCommit = true;
            }
          },
        });
        try {
          parentId = assertNumber(getProp(opened1.root, "id"), "opened1.root.id");
          await callAsyncMethod(
            opened1.root,
            "submit",
            { type: "input", content: "START_DUP_A" },
            host.backgroundContext,
          );
          await crashSignal;
          await opened1.close();
        } finally {
          await opened1.close();
        }
        const expectedInterruptedTaskId = assertNumber(
          interruptedDelegateTaskId,
          "interrupted delegate ToolTask id",
        );
        const expectedDupAConvId = assertNumber(
          preCloseDupAConvId,
          "pre-close committed dup-a childConversationId",
        );
        const expectedDupARunId = assertNumber(
          preCloseDupARunId,
          "pre-close committed dup-a runId",
        );
        assertSame(
          expectedDupARunId,
          expectedInterruptedTaskId,
          "pre-close dup-a runId must match the interrupted delegate ToolTask id",
        );

        const replayedTerminalToolTaskIds: number[] = [];
        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses(),
          onCommit: (batches) => {
            const terminalTaskId = findTerminalToolTaskId(batches);
            if (terminalTaskId !== undefined) {
              replayedTerminalToolTaskIds.push(terminalTaskId);
            }
          },
        });
        try {
          callMethod(opened2.harness, "resume");
          await waitForHarnessQuiet(host, opened2.harness, "replayed dup-a quiet");
          assert.ok(
            replayedTerminalToolTaskIds.includes(expectedInterruptedTaskId),
            `reopen replay must settle the exact interrupted delegate ToolTask id=${expectedInterruptedTaskId}; saw ${JSON.stringify(replayedTerminalToolTaskIds)}`,
          );

          await submitAndWait(host, opened2.root, "START_DUP_B");
          await waitForHarnessQuiet(host, opened2.harness, "dup-b quiet");

          await submitAndWait(host, opened2.root, "LIST_RUNS_CHECK");
          const entries = await allConversationEntries(host, opened2.root);
          const delegateResults = findToolResults(entries, "delegate");
          assert.equal(
            delegateResults.length,
            2,
            `expected parent conversation to contain 2 completed delegate ToolResultEntries (resumed A + B), got ${delegateResults.length}`,
          );
          const delegateA = delegateResults.find((msg) => {
            if (msg["isError"] === true) {
              return false;
            }
            const rec = parseToolResultMessageJson(msg, "resumed dup-a delegate ToolResult");
            return rec["name"] === "dup-a";
          });
          assert.ok(
            delegateA !== undefined,
            "reopened parent conversation must contain the completed delegate ToolResultEntry for dup-a",
          );
          const delegateAJson = parseToolResultMessageJson(delegateA, "dup-a delegate JSON");
          assert.equal(
            delegateAJson["conversationId"],
            expectedDupAConvId,
            "resumed dup-a ToolResult must reuse exact pre-close childConversationId",
          );
          assertSame(
            delegateAJson["runId"],
            expectedDupARunId,
            "resumed dup-a ToolResult must reuse exact pre-close runId",
          );
          const listResults = findToolResults(entries, "agent_runs");
          assert.ok(listResults.length >= 1, "expected agent_runs list result");
          const parsed = parseToolResultMessageJson(listResults.at(-1) ?? {}, "agent_runs list");
          const runs = assertArray(parsed["runs"], "agent_runs list runs");
          const runIds = new Set(
            runs.map((r) => assertNumber(assertRecord(r, "run")["runId"], "run.runId")),
          );
          const convIds = new Set(
            runs.map((r) =>
              assertNumber(assertRecord(r, "run")["conversationId"], "run.conversationId"),
            ),
          );
          assert.equal(runIds.size, 2, `expected exactly 2 distinct children, got ${runIds.size}`);
          assert.equal(
            convIds.size,
            2,
            `expected exactly 2 distinct conversations, got ${convIds.size}`,
          );
          const runARec = assertRecord(
            runs.find((r) => isRecord(r) && r["name"] === "dup-a"),
            "dup-a run",
          );
          const runBRec = assertRecord(
            runs.find((r) => isRecord(r) && r["name"] === "dup-b"),
            "dup-b run",
          );
          assert.equal(
            runARec["status"],
            "answered",
            "resumed dup-a ToolTask must settle as answered",
          );
          assert.equal(
            runARec["conversationId"],
            expectedDupAConvId,
            `resumed dup-a run must keep original childConversationId=${expectedDupAConvId}, got ${String(runARec["conversationId"])}`,
          );
          assert.equal(
            runARec["runId"],
            expectedDupARunId,
            `resumed dup-a run must keep original runId=${expectedDupARunId}, got ${String(runARec["runId"])}`,
          );
          assert.equal(
            runBRec["status"],
            "answered",
            "second identical-callId run dup-b must settle as answered",
          );
          const convA = await callAsyncMethod(
            opened2.harness,
            "conversation",
            assertNumber(runARec["conversationId"], "dup-a conversationId"),
            host.backgroundContext,
          );
          const convB = await callAsyncMethod(
            opened2.harness,
            "conversation",
            assertNumber(runBRec["conversationId"], "dup-b conversationId"),
            host.backgroundContext,
          );
          const entriesA = await allConversationEntries(host, convA);
          const entriesB = await allConversationEntries(host, convB);
          assert.ok(
            entriesA.some((entry) => JSON.stringify(entry).includes("CHILD_A_OK")),
            "resumed dup-a child must have produced CHILD_A_OK",
          );
          assert.ok(
            entriesB.some((entry) => JSON.stringify(entry).includes("CHILD_B_OK")),
            "dup-b child must have produced CHILD_B_OK",
          );
          return "replayed native taskId settled dup-a with 0 duplicates; identical provider callId created 2 settled children";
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

async function checkReadOnlyAndContinuationUpgrade(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: readOnly blocks direct & nested edits; continue readOnly:false restores",
    async () => {
      const helpers = getFauxHelpers(host);
      const workspaceDir = createShortTempDir("ps-6cell-dur-ro-");
      const targetFile = join(workspaceDir, "guarded.txt");
      writeFileSync(targetFile, "ORIGINAL_SAFE_CONTENT");
      let roChildStep = 0;
      let unlockedStep = 0;
      let delegatedRunId = 0;
      let parentId: number;

      try {
        const responses = createRoutedResponder((ctx) => {
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);

          if (userText === actorInputText(host, "RO_UNLOCK_AND_WRITE", "parent", parentId)) {
            unlockedStep += 1;
            if (unlockedStep === 1) {
              return makeToolCallMessage(helpers, [
                [
                  "write",
                  { path: targetFile, content: "UNLOCKED_MUTATION_OK" },
                  "ro-write-unlocked",
                ],
              ]);
            }
            return makeTextMessage(helpers, "UNLOCKED_WRITE_DONE");
          }
          if (userText === actorInputText(host, "RO_TRY_DIRECT_AND_NESTED", "parent", parentId)) {
            roChildStep += 1;
            if (roChildStep === 1) {
              return makeToolCallMessage(helpers, [
                ["write", { path: targetFile, content: "DIRECT_BAD_WRITE" }, "ro-direct-write"],
              ]);
            }
            if (roChildStep === 2) {
              return makeToolCallMessage(helpers, [
                [
                  "codemode",
                  {
                    code: `return await tools.write({ path: ${JSON.stringify(targetFile)}, content: "NESTED_BAD_WRITE" });`,
                  },
                  "ro-nested-write",
                ],
              ]);
            }
            return makeTextMessage(helpers, "RO_ATTEMPTS_DONE");
          }
          if (last?.["role"] === "toolResult") {
            return makeTextMessage(helpers, "PARENT_RO_TOOL_ACK");
          }
          if (userText === "START_READONLY_CHILD") {
            return makeToolCallMessage(helpers, [
              [
                "delegate",
                { task: "RO_TRY_DIRECT_AND_NESTED", name: "ro-child", readOnly: true },
                "del-ro",
              ],
            ]);
          }
          if (userText === "UNLOCK_CHILD_NOW") {
            return makeToolCallMessage(helpers, [
              [
                "agent_runs",
                {
                  action: "continue",
                  runId: delegatedRunId,
                  prompt: "RO_UNLOCK_AND_WRITE",
                  readOnly: false,
                },
                "cont-unlock",
              ],
            ]);
          }
          return makeTextMessage(helpers, "PARENT_RO_OK");
        });

        const opened = await openDurableHarness(host, {
          withCodingTools: true,
          workspaceDir,
          responses,
        });
        try {
          parentId = assertNumber(getProp(opened.root, "id"), "parent conversation");
          await submitAndWait(host, opened.root, "START_READONLY_CHILD");
          await waitForHarnessQuiet(host, opened.harness, "readOnly child quiet");
          const entries = await allConversationEntries(host, opened.root);
          const delResults = findToolResults(entries, "delegate");
          const receipt = parseToolResultMessageJson(delResults[0] ?? {}, "ro delegate");
          delegatedRunId = assertNumber(receipt["runId"], "ro delegate runId");
          const roChildConvId = assertNumber(
            receipt["conversationId"],
            "ro delegate conversationId",
          );

          // Verify readOnly child conversation recorded BOTH direct and nested mutation probes AND explicitly blocked both.
          const roChildConv = await callAsyncMethod(
            opened.harness,
            "conversation",
            roChildConvId,
            host.backgroundContext,
          );
          const roChildEntries = await allConversationEntries(
            host,
            assertRecord(roChildConv, "readOnly child conversation"),
          );
          const directWriteResults = findToolResults(roChildEntries, "write");
          const directProbe = directWriteResults.find(
            (msg) => msg["toolCallId"] === "ro-direct-write",
          );
          assert.equal(
            assertRecord(
              directProbe,
              `readOnly child direct write probe ToolResult (entries=${JSON.stringify(roChildEntries)}, reports=${JSON.stringify(opened.reports)})`,
            )["isError"],
            true,
            `direct write probe must be explicitly blocked under readOnly:true; got ${JSON.stringify(directProbe)}`,
          );
          const nestedWriteResults = findToolResults(roChildEntries, "codemode");
          const nestedProbe = nestedWriteResults.find(
            (msg) => msg["toolCallId"] === "ro-nested-write",
          );
          assert.equal(
            assertRecord(
              nestedProbe,
              `readOnly child nested codemode write probe ToolResult (entries=${JSON.stringify(roChildEntries)})`,
            )["isError"],
            true,
            `nested codemode write probe must be explicitly blocked under readOnly:true; got ${JSON.stringify(nestedProbe)}`,
          );

          assert.equal(
            readFileSync(targetFile, "utf8"),
            "ORIGINAL_SAFE_CONTENT",
            "readOnly child must not modify guarded.txt via direct or nested tool calls",
          );

          await submitAndWait(host, opened.root, "UNLOCK_CHILD_NOW");
          await waitForHarnessQuiet(host, opened.harness, "unlocked child quiet");
          assert.equal(
            readFileSync(targetFile, "utf8"),
            "UNLOCKED_MUTATION_OK",
            "continuation with readOnly:false must restore write permission on guarded.txt",
          );
          return "direct & nested edits blocked under readOnly:true; restored under readOnly:false";
        } finally {
          await opened.close();
        }
      } finally {
        if (!keepTemp) {
          removeTempDir(workspaceDir);
        }
      }
    },
  );
}

async function checkCrashBeforeReporterDispatch(
  host: DurableHost,
  checks: CellCheckResult[],
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "durable: close/reopen before reporter dispatch delivers single notice",
    async () => {
      const helpers = getFauxHelpers(host);
      const tempDir = createShortTempDir("ps-6cell-dur-rep-");
      const dbPath = join(tempDir, "reporter.sqlite");
      let reporterDelivered = 0;

      let sawChildAnswer = false;
      let parentNoticesBeforeClose = 0;
      let parentId: number | undefined;
      let releaseCrash: (() => void) | undefined;
      const reporterIntercepted = new Promise<void>((resolve) => {
        releaseCrash = resolve;
      });

      const makeResponses = (phase: "crash" | "recover"): readonly unknown[] =>
        createRoutedResponder((ctx) => {
          const last = lastNonSystemMessage(ctx);
          const userText = latestUserText(ctx);
          if (last?.["role"] === "toolResult") {
            return makeTextMessage(helpers, "PARENT_DISPATCH_LAUNCHED");
          }
          if (userText === actorInputText(host, "REPORTER_CHILD_TASK", "parent", parentId)) {
            return makeTextMessage(helpers, "REPORTER_CRASH_ANSWER_77");
          }
          if (userText.includes("REPORTER_CRASH_ANSWER_77")) {
            if (phase === "crash") {
              parentNoticesBeforeClose += 1;
            } else {
              reporterDelivered += 1;
            }
            return makeTextMessage(helpers, "PARENT_RECEIVED_REPORTER_NOTICE");
          }
          if (userText === "LAUNCH_REPORTER_CHILD") {
            return makeToolCallMessage(helpers, [
              ["delegate", { task: "REPORTER_CHILD_TASK", name: "reporter-child" }, "del-rep"],
            ]);
          }
          return makeTextMessage(helpers, "PARENT_REP_ACK");
        });

      try {
        const opened1 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses("crash"),
          beforeCommit: (batches) => {
            if (
              parentId !== undefined &&
              sawChildAnswer &&
              hasParentSubmissionWrite(batches, parentId)
            ) {
              releaseCrash?.();
              throw new Error("SIMULATED_CRASH_BEFORE_REPORTER_DISPATCH");
            }
          },
          onCommit: (batches) => {
            if (
              parentId !== undefined &&
              !sawChildAnswer &&
              hasChildAssistantAnswerWrite(batches, "REPORTER_CRASH_ANSWER_77", parentId)
            ) {
              sawChildAnswer = true;
            }
          },
        });
        try {
          parentId = assertNumber(getProp(opened1.root, "id"), "opened1.root.id");
          await callAsyncMethod(
            opened1.root,
            "submit",
            { type: "input", content: "LAUNCH_REPORTER_CHILD" },
            host.backgroundContext,
          );
          await reporterIntercepted;
          assert.equal(
            parentNoticesBeforeClose,
            0,
            "parent must have received 0 completion notices before simulated reporter crash",
          );
          await opened1.close();
        } finally {
          await opened1.close();
        }

        const opened2 = await openDurableHarness(host, {
          sqliteFile: dbPath,
          responses: makeResponses("recover"),
        });
        try {
          callMethod(opened2.harness, "resume");
          await waitForHarnessQuiet(host, opened2.harness, "recovered reporter quiet");
          const parentEntries = await allConversationEntries(host, opened2.root);
          const matchingNotices = parentEntries.filter(
            (entry) =>
              entry["kind"] !== "pi.assistant" &&
              JSON.stringify(entry).includes("REPORTER_CRASH_ANSWER_77"),
          );
          assert.equal(
            matchingNotices.length,
            1,
            `expected exactly 1 parent completion notice after reopen, got ${matchingNotices.length}`,
          );
          assert.equal(
            reporterDelivered,
            1,
            `expected reporterDelivered === 1 after reopen, got ${reporterDelivered}`,
          );
          return "reopen before reporter dispatch delivered exactly 1 parent notice";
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

async function main(): Promise<void> {
  const cellNum = Number(process.env["COMPAT_CELL"]);
  assert.ok(
    cellNum === 3 || cellNum === 4,
    `Expected COMPAT_CELL=3 or 4, got ${String(process.env["COMPAT_CELL"])}`,
  );
  const cell: CellId = cellNum;
  const label = cell === 3 ? "Official Durable 1.12.0" : "Fitch Durable 1.12.0";
  const targetRoot = assertString(process.env["COMPAT_TARGET_ROOT"], "COMPAT_TARGET_ROOT");
  const durableRoot = assertString(process.env["COMPAT_DURABLE_ROOT"], "COMPAT_DURABLE_ROOT");
  const expectedAncestor = assertString(
    process.env["COMPAT_EXPECTED_ANCESTOR"],
    "COMPAT_EXPECTED_ANCESTOR",
  );
  const reportFile = process.env["COMPAT_REPORT_FILE"];
  const keepTemp = process.env["COMPAT_KEEP_TEMP"] === "1";

  const startedAt = Date.now();
  const checks: CellCheckResult[] = [];
  let graph: Record<string, string> = {};

  globalThis.fetch = async () => {
    throw new Error(`Cell ${cell} forbids all network requests`);
  };

  try {
    let host: DurableHost | undefined;
    await runCheck(checks, "graph: verify Durable & target exports['./durable']", async () => {
      const loaded = await loadDurableHost(cell, durableRoot, expectedAncestor, targetRoot);
      host = loaded.host;
      graph = loaded.graph;
      return graph["@earendil-works/pi-durable"];
    });
    assert.ok(host !== undefined);
    await checkDelegationForkAndCompletion(host, checks);
    await checkCallIdCollisionAndNativeReplay(host, checks, keepTemp);
    await checkReadOnlyAndContinuationUpgrade(host, checks, keepTemp);
    await checkCrashBeforeReporterDispatch(host, checks, keepTemp);
    await checkStopNoResurrectionAndIntercomWake(host, checks, keepTemp);
    await checkReviewGuidance(host, checks);
    await checkExternalTransportCrashReplaySafety(host, checks, keepTemp);
    await checkExternalBatchIntercom(host, checks, keepTemp);
    await checkNestedIntercomReceipts(host, checks, keepTemp);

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
