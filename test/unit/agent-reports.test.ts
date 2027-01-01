import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodemodeExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { confirmsReportConsumption } from "../../src/agent/reports.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { SteeringBudget } from "../../src/agent/steering-budget.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text, textAt } from "../support/assertions.ts";
import {
  branchCompletionEntries,
  createAttachedDeliverySession,
  KiB,
} from "../support/completion-delivery.ts";
import { keepCheckpointTail } from "../support/completion-rollover.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

nodeTest("report consumption requires actual token usage, not only cost", () => {
  const message = fauxAssistantMessage("A reply");
  const usage = {
    totalTokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
  };
  assert.equal(confirmsReportConsumption({ ...message, usage }), false);
  for (const field of ["totalTokens", "input", "output", "cacheRead", "cacheWrite"] as const) {
    assert.equal(confirmsReportConsumption({ ...message, usage: { ...usage, [field]: 1 } }), true);
  }
});

function reportDetails(manager: SessionManager, id: string) {
  return {
    owner: manager.getSessionId(),
    id,
    name: "Builder",
    completed: true,
    reportVersion: 1,
    result: { status: "completed" },
  };
}

function appendReport(manager: SessionManager, id: string, details: object = {}) {
  return manager.appendCustomMessageEntry("agent-completion", "Private report body", true, {
    ...reportDetails(manager, id),
    ...details,
  });
}

async function openParent(
  t: TestContext,
  file?: string,
  options: Pick<Parameters<typeof createNativeSessionFixture>[0], "settings" | "configure"> = {},
) {
  const agentDir = getPiAgentDir();
  const cwd = homedir();
  const manager =
    file !== undefined
      ? SessionManager.open(file)
      : SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const { session, faux, pi, dispose } = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
    ...options,
    async configure(extension) {
      agents(extension);
      await createCodemodeExtension({ mode: "on", models: false })(extension);
      await options.configure?.(extension);
    },
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await dispose();
      }
    }
  };
  t.after(close);
  session.setActiveToolsByName(["codemode", "agent_runs"]);
  const tool = session.agent.state.tools.find(({ name }) => name === "agent_runs");
  assert.ok(tool);
  const run = (args: object) => tool.execute(randomUUID(), args);
  const pending = (offset = 0) => run({ action: "unhandled", offset });
  const ids = async () =>
    records(record((await pending()).details)["runs"]).map((row) => text(row["id"]));
  return { manager, session, faux, pi, run, pending, ids, close };
}

const rollover = "Automatic context rollover recovery record.\nEarlier task";

nodeTest(
  "report decisions survive codemode, restart, and automatic rollovers on their branch",
  async (t) => {
    const { manager, session, faux, ids, close } = await openParent(t);
    const first = randomUUID();
    const second = randomUUID();
    appendReport(manager, randomUUID(), { reportVersion: undefined });
    appendReport(manager, randomUUID(), { owner: randomUUID() });
    const message = appendReport(manager, first);
    manager.appendContextEdit(message, null);
    assert.deepEqual(await ids(), []);
    manager.appendContextEdit(message, { content: "Edited report body" });
    manager.appendCustomEntry("agent-results-handled", { owner: randomUUID(), ids: [first] });
    manager.appendCustomEntry("agent-results-handled", {
      owner: manager.getSessionId(),
      ids: [second],
    });
    appendReport(manager, second, { result: undefined, status: "interrupted" });
    for (const reason of ["threshold", "overflow", "rollover"]) {
      manager.appendCompaction(rollover, null, 100, { posthorse: 1, reason });
    }
    const beforeReview = text(manager.getLeafId());
    assert.deepEqual(await ids(), [first, second]);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `const page = JSON.parse(await tools.agent_runs({action:"unhandled"}));
          return await tools.agent_runs({action:"handled", id:page.runs[0].id});`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Reviewed."),
    ]);
    await session.prompt("Act on the first report.");
    assert.deepEqual(await ids(), [second]);
    manager.appendCompaction(rollover, null, 100, { posthorse: 1, reason: "rollover" });
    await close();
    const reopened = await openParent(t, text(manager.getSessionFile()));
    assert.deepEqual(await reopened.ids(), [second]);
    await reopened.session.navigateTree(beforeReview, { summarize: false });
    assert.deepEqual(await reopened.ids(), [first, second]);
    for (const [summary, details] of [
      [rollover, { posthorse: 1, reason: "explicit" }],
      ["Native compact", undefined],
      ["Unrelated handoff", { posthorse: 1, reason: "threshold" }],
    ] as const) {
      reopened.manager.appendCompaction(summary, beforeReview, 100, details);
      assert.deepEqual(await reopened.ids(), []);
      await assert.rejects(
        reopened.run({ action: "handled", id: first }),
        /No matching child report/u,
      );
      await reopened.session.navigateTree(beforeReview, { summarize: false });
    }
  },
);

nodeTest(
  "a native threshold cut carries only first presentations and their decisions",
  async (t) => {
    const discarded = "discarded-report";
    const seen = "seen-report";
    const first = "fresh-report-one";
    const second = "fresh-report-two";
    const reviewed = "fresh-already-reviewed";
    const cuts: string[] = [];
    const requests: string[] = [];
    const atReview: string[][] = [];
    const results: boolean[] = [];
    const parent = await openParent(t, undefined, {
      settings: {
        steeringMode: "all",
        compaction: { enabled: true, reserveTokens: 114_000, keepRecentTokens: 1 },
      },
      configure(pi) {
        pi.registerVirtualModel({
          provider: "fixture-router",
          id: "route",
          name: "Fixture router",
          contextWindow: 128_000,
          maxTokens: 16_000,
          route: () => ({ model: parent.faux.getModel(), thinkingLevel: "off" }),
        });
        pi.registerTool({
          name: "grow",
          label: "Grow",
          description: "Produce enough tool output for routed preflight compaction.",
          parameters: { type: "object", properties: {} },
          execute: async () => ({
            content: [{ type: "text", text: "Tool output.".padEnd(16 * KiB, "x") }],
            details: {},
          }),
        });
        pi.on("session_before_compact", async ({ preparation, reason }) => {
          if (reason !== "threshold") {
            return;
          }
          const kept = branchCompletionEntries(parent.manager).find(
            (entry) => record(entry.details)["id"] === seen,
          );
          assert.ok(kept);
          atReview.push(await parent.ids());
          await parent.run({ action: "handled", id: reviewed });
          return {
            compaction: {
              firstKeptEntryId: kept.id,
              summary: "Native checkpoint.",
              tokensBefore: preparation.tokensBefore,
            },
          };
        });
        pi.on("session_compact", ({ reason }) => {
          cuts.push(reason);
        });
        pi.on("tool_result", ({ toolName, isError }) => {
          if (toolName === "agent_runs") {
            results.push(isError);
          }
        });
      },
    });
    const { manager, session, faux, pi } = parent;
    const route = session.modelRuntime.getModel("fixture-router", "route");
    assert.ok(route);
    await session.setModel(route);
    await session.modelRuntime.refresh({ allowNetwork: false });
    session.setActiveToolsByName(["grow", "agent_runs"]);
    const send = (id: string) =>
      pi.sendMessage(
        {
          customType: "agent-completion",
          content: `Report body: ${id}`,
          display: true,
          details: reportDetails(manager, id),
        },
        { deliverAs: "steer", triggerTurn: true },
      );
    faux.setResponses([
      () => {
        send(discarded);
        send(seen);
        return fauxAssistantMessage("Keep working.");
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return fauxAssistantMessage("The first two reports were presented.");
      },
      () => {
        send(first);
        send(second);
        send(reviewed);
        return fauxAssistantMessage(fauxToolCall("grow", {}), { stopReason: "toolUse" });
      },
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        atReview.push(await parent.ids());
        return fauxAssistantMessage(
          fauxToolCall("agent_runs", {
            action: "handled",
            ids: [second, seen],
          }),
          { stopReason: "toolUse" },
        );
      },
      async () => {
        atReview.push(await parent.ids());
        return fauxAssistantMessage(
          fauxToolCall("agent_runs", {
            action: "handled",
            ids: [first, reviewed],
          }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("Done."),
    ]);
    await session.prompt("Prior context.".padEnd(48 * KiB, "x"));
    await session.prompt("Run the tool.");
    await session.waitForIdle();

    assert.deepEqual(cuts, ["threshold"], session.agent.state.errorMessage);
    assert.ok(text(requests[0]).includes(`Report body: ${seen}`));
    const request = text(requests[1]);
    assert.ok(request.includes(`Report body: ${seen}`), "a seen report is still retained");
    assert.ok(!request.includes(`Report body: ${discarded}`), "summarized history stays discarded");
    for (const id of [first, second, reviewed]) {
      assert.equal(request.split(`Report body: ${id}`).length, 2);
    }
    assert.deepEqual(atReview, [
      [discarded, seen, first, second, reviewed],
      [first, second],
      [first, second],
    ]);
    assert.deepEqual(results, [true, false]);
    assert.deepEqual(await parent.ids(), [second]);
    const receipts = () =>
      branchCompletionEntries(manager).map((entry) => record(entry.details)["id"]);
    assert.deepEqual(receipts(), [discarded, seen, first, second, reviewed]);
    await parent.close();

    const reopened = await openParent(t, text(manager.getSessionFile()), {
      settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
    });
    assert.deepEqual(await reopened.ids(), [second]);
    await assert.rejects(
      reopened.run({ action: "handled", ids: [second, seen] }),
      /No matching child report/u,
    );
    assert.deepEqual(await reopened.ids(), [second]);
    await reopened.run({ action: "handled", ids: [first, second, reviewed] });
    assert.deepEqual(await reopened.ids(), []);
    assert.deepEqual(
      branchCompletionEntries(reopened.manager).map((entry) => record(entry.details)["id"]),
      receipts(),
    );

    // Even an unconsumed receipt retained by an explicit native /compact starts a new set.
    const manual = "pending-at-manual-compact";
    const kept = appendReport(reopened.manager, manual);
    reopened.pi.on("session_before_compact", ({ preparation }) => ({
      compaction: {
        summary: "Manual checkpoint.",
        firstKeptEntryId: kept,
        tokensBefore: preparation.tokensBefore,
      },
    }));
    assert.deepEqual(await reopened.ids(), [manual]);
    await reopened.session.compact();
    assert.ok(
      reopened.manager
        .buildSessionProjection()
        .entries.some(
          ({ sourceEntry, messages }) => sourceEntry.id === kept && messages.length > 0,
        ),
    );
    assert.deepEqual(await reopened.ids(), []);
    await assert.rejects(
      reopened.run({ action: "handled", id: manual }),
      /No matching child report/u,
    );
  },
);

nodeTest(
  "a threshold cut prices and lists reports without a confirmed first presentation",
  async (t) => {
    for (const reason of ["aborted", "error", "stop"] as const) {
      await t.test(reason, async (subtest) => {
        let rejectRoute = false;
        const attached = await createAttachedDeliverySession(subtest, {
          settings: {
            steeringMode: "all",
            compaction: { enabled: true, reserveTokens: 114_000, keepRecentTokens: 5000 },
          },
          configure(extension) {
            agents(extension);
            extension.registerVirtualModel({
              provider: "fixture-router",
              id: "route",
              name: "Fixture router",
              contextWindow: 128_000,
              maxTokens: 16_000,
              route() {
                if (rejectRoute) {
                  throw new Error("No provider request from this route.");
                }
                return { model: attached.faux.getModel(), thinkingLevel: "off" };
              },
            });
          },
        });
        const { session, faux, pi, context, sessionManager: manager } = attached;
        const route = session.modelRuntime.getModel("fixture-router", "route");
        assert.ok(route);
        session.setAutoCompactionEnabled(false);
        faux.setResponses([fauxAssistantMessage("Intro reply."), fauxAssistantMessage("Seeded.")]);
        await session.prompt("Intro.");
        await session.prompt("Old context.".padEnd(48 * KiB, "x"));
        await session.waitForIdle();
        session.setAutoCompactionEnabled(true);

        const id = "first-presentation";
        const marker = "First-presentation report body.";
        let stopping: Promise<void> | undefined;
        let omittedReply: string | undefined;
        let seen = false;
        if (reason === "aborted") {
          pi.on("message_end", ({ message }) => {
            if (message.role === "custom" && record(message.details)["id"] === id && !stopping) {
              stopping = session.abort();
            }
          });
        } else if (reason === "error") {
          rejectRoute = true;
          await session.setModel(route);
        } else {
          faux.setResponses([
            ({ messages }) => {
              seen = JSON.stringify(messages).includes(marker);
              return fauxAssistantMessage("Confirmed first presentation.");
            },
          ]);
          pi.on("turn_end", ({ entries, messageEntryId }) => {
            if (omittedReply === undefined) {
              omittedReply = messageEntryId;
              return {
                entries: [
                  ...entries,
                  { type: "context_edit", targetId: messageEntryId, replacement: null },
                ],
              };
            }
            return;
          });
        }
        const sentBefore = faux.state.callCount;
        pi.sendMessage(
          {
            customType: "agent-completion",
            content: marker,
            display: true,
            details: reportDetails(manager, id),
          },
          { deliverAs: "steer", triggerTurn: true },
        );
        await session.waitForIdle();
        await stopping;
        assert.equal(faux.state.callCount - sentBefore, reason === "stop" ? 1 : 0);
        assert.equal(seen, reason === "stop");
        const assistant =
          omittedReply === undefined ? manager.getLeafEntry() : manager.getEntry(omittedReply);
        assert.ok(assistant?.type === "message" && assistant.message.role === "assistant");
        assert.equal(assistant.message.stopReason, reason);
        rejectRoute = false;
        await session.setModel(route);
        await session.modelRuntime.refresh({ allowNetwork: false });

        keepCheckpointTail(pi);
        let cut = false;
        let pricedBytes: number | undefined;
        pi.on("session_compact", (event) => {
          cut ||= event.reason === "threshold";
        });
        const requests: string[] = [];
        let cutBeforeDispatch = false;
        let pending: unknown[] | undefined;
        faux.setResponses([
          async ({ messages }) => {
            cutBeforeDispatch = cut;
            requests.push(JSON.stringify(messages));
            const budget = new SteeringBudget();
            budget.startRun(context.signal);
            pricedBytes = budget.commitCompaction(context, [], () => 1000, true)?.pricedBytes;
            const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
            assert.ok(tool);
            const reply = await tool.execute("pending", { action: "unhandled" });
            pending = records(record(reply.details)["runs"]).map((row) => row["id"]);
            return fauxAssistantMessage("Reviewed.");
          },
        ]);
        await session.prompt("Next task.".padEnd(8 * KiB, "u"));
        await session.waitForIdle();
        assert.ok(cutBeforeDispatch);
        const request = text(requests[0]);
        assert.equal(request.split(marker).length, 2);
        assert.ok(
          !request.includes("Confirmed first presentation."),
          "the receipt is not replayed",
        );
        assert.deepEqual(pending, reason === "stop" ? [] : [id]);
        assert.equal(pricedBytes, reason === "stop" ? 0 : Buffer.byteLength(marker));
        assert.deepEqual(
          branchCompletionEntries(manager).map((entry) => record(entry.details)["id"]),
          [id],
        );
      });
    }
  },
);

nodeTest(
  "pending report pages omit bodies and resolve decisions atomically by run ID",
  async (t) => {
    const { manager, pending, run, ids } = await openParent(t);
    const first = "deadbeef-1111-4111-8111-111111111111";
    const second = "deadbeef-2222-4222-8222-222222222222";
    const more = Array.from(
      { length: 49 },
      (_, index) => `feed${String(index).padStart(3, "0")}0-1111-4111-8111-111111111111`,
    );
    appendReport(manager, first);
    appendReport(manager, second, { result: { status: "failed" } });
    for (const id of more) {
      appendReport(manager, id);
    }
    const response = await pending();
    assert.doesNotMatch(textAt(response.content), /Private report body/u);
    const page = record(response.details);
    assert.equal(page["total"], 51);
    assert.equal(page["nextOffset"], 50);
    const rows = records(page["runs"]);
    assert.equal(rows.find((row) => row["id"] === second)?.["status"], "failed");
    const tail = records(record((await pending(50)).details)["runs"]);
    assert.equal(tail.length, 1);
    assert.deepEqual(
      new Set([...rows, ...tail].map((row) => row["id"])),
      new Set([first, second, ...more]),
    );
    for (const invalid of ["deadbeef", "feed000", "Builder", randomUUID()]) {
      await assert.rejects(run({ action: "handled", ids: [first, invalid] }), /ambiguous|report/iu);
    }
    assert.ok((await ids()).includes(first), "a partially valid batch cannot handle a report");
    await run({ action: "handled", ids: ["DEADBEEF-1", second] });
    await run({ action: "handled", id: second });
    assert.deepEqual(new Set(await ids()), new Set(more));
  },
);

nodeTest("a continuation decision handles a late report only on its own branch", async (t) => {
  const cwd = homedir();
  const agentDir = getPiAgentDir();
  const manager = SessionManager.inMemory(cwd);
  const owner = manager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const child = SessionManager.create(cwd, base);
  child.appendMessage({ role: "user", content: "Do the assignment.", timestamp: Date.now() });
  child.appendMessage(fauxAssistantMessage("The assignment is complete."));
  const launch = {
    ...usageLaunch(text(child.getSessionFile())),
    owner,
    sessionId: child.getSessionId(),
    cwd,
    agentDir,
  };
  const dir = runDirectory(base, launch.id);
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "result.json"), {
    owner,
    id: launch.id,
    status: "completed",
    endedAt: Date.now(),
  });
  // Stand in for a resident child actor; this test exercises the parent's continuation decision.
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: randomUUID() });
  const { session, pi, context, dispose } = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
  });
  t.after(dispose);
  const ownerContext = {
    base,
    owner,
    pi,
    ctx: context,
    shutdown: new AbortController().signal,
    scanCompletions: () => undefined,
    report: (message: string) => assert.fail(message),
  };
  const handled = async () => {
    const reply = await executeOwnerRuns(ownerContext, { action: "inspect", id: launch.id });
    return record(reply.details)["handled"];
  };
  const before = manager.appendCustomEntry("before-continuation", {});
  assert.equal(await handled(), undefined);
  await executeOwnerRuns(ownerContext, { action: "continue", id: launch.id, prompt: "Follow up" });
  appendReport(manager, launch.id);
  assert.equal(await handled(), true);
  await session.navigateTree(before, { summarize: false });
  appendReport(manager, launch.id);
  assert.equal(await handled(), false);
});
