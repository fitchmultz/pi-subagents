import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { record } from "../support/assertions.ts";
import {
  branchCompletionEntries,
  createAttachedDeliverySession,
  KiB,
} from "../support/completion-delivery.ts";

import {
  completionReceiptIds,
  hasBeforeRequest,
  listRuns,
  oldPrompt,
  rolloverSettings,
  seedOldContext,
} from "../support/completion-rollover.ts";

nodeTest(
  "a child finishing in a native threshold checkpoint reaches the first continued request",
  { timeout: 5_000 },
  async (t) => {
    const output = "Child finished during the provider checkpoint.";
    const compactions: SessionCompactEvent[] = [];
    const ready = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let ended = 0;
    const { session, faux, pi, finish, inspect, sessionManager } =
      await createAttachedDeliverySession(t, {
        settings: rolloverSettings,
        configure(ext, { sessionManager: manager }) {
          ext.on("session_compact", () => {
            manager.appendCustomMessageEntry(
              "checkpoint-context",
              "Context added at commit.",
              false,
            );
          });
          agents(ext);
          ext.on("session_compact", (event) => {
            compactions.push(event);
          });
          ext.on("agent_end", () => {
            ended++;
          });
        },
      });
    const sends = t.mock.method(pi, "sendMessage");
    const receipts = () => completionReceiptIds(sessionManager);
    const requests: { ended: number; receipts: unknown[]; seen: boolean }[] = [];
    const capture = ({ messages }: TranscriptContext) => {
      requests.push({
        ended,
        receipts: receipts(),
        seen: JSON.stringify(messages).includes(output),
      });
      return fauxAssistantMessage("Done.");
    };
    faux.setResponses([
      listRuns(),
      async () => {
        ready.resolve(undefined);
        await release.promise;
        return fauxAssistantMessage("Checkpoint.");
      },
      capture,
      capture,
    ]);
    const prompting = session.prompt(oldPrompt);
    try {
      await ready.promise;
      const { id } = finish(output).launch;
      await inspect(id);
      assert.deepEqual(compactions, [], "the provider is still preparing the checkpoint");
      assert.deepEqual(receipts(), []);
      assert.equal(sends.mock.callCount(), 0);
      release.resolve(undefined);
      await prompting;
      await session.waitForIdle();
      assert.deepEqual(
        compactions.map(({ reason, willRetry }) => [reason, willRetry]),
        [["threshold", false]],
      );
      assert.deepEqual(requests, [{ ended: 0, receipts: [id], seen: true }]);
      assert.deepEqual(receipts(), [id], "the original run records one receipt without a wake");
      assert.deepEqual(
        sends.mock.calls.map(({ arguments: [message, options] }) => [
          record(message)["origin"],
          options?.deliverAs,
          options?.triggerTurn,
        ]),
        [[{ kind: "agent", name: "Child 1" }, "steer", true]],
      );
    } finally {
      release.resolve(undefined);
      await prompting;
    }
  },
);

async function checkPendingReport(t: TestContext, steeringMode: "all" | "one-at-a-time") {
  const outputs = [
    "Earlier report.".padEnd(24 * KiB, "a"),
    "Fits the new budget.".padEnd(10 * KiB, "b"),
    "Exceeds the remaining budget.".padEnd(10 * KiB, "c"),
  ] as const;
  const admittedAtCommit: string[] = [];
  const admittedBeforeRequest: string[] = [];
  const gates: boolean[] = [];
  const previews: boolean[] = [];
  const requests: number[][] = [];
  const attached = await createAttachedDeliverySession(t, {
    settings: { ...rolloverSettings, steeringMode },
    configure(pi, { finish }) {
      agents(pi);
      pi.on("tool_execution_end", async (event) => {
        if (event.toolName === "agent_runs") {
          const report = finish(outputs[0]);
          await attached.inspect(report.launch.id);
        }
      });
      pi.on("session_compact", (event) => {
        assert.equal(event.reason, "threshold");
        gates.push(hasBeforeRequest(event));
        previews.push("pendingMessages" in event);
        admittedAtCommit.push(
          ...sends.mock.calls.map(({ arguments: [message] }) =>
            String(record(message.details)["id"]),
          ),
        );
      });
    },
  });
  const { session, faux, finish, inspect, sessionManager } = attached;
  const sends = t.mock.method(attached.pi, "sendMessage");
  const capture = ({ messages }: TranscriptContext) => {
    if (requests.length === 0) {
      admittedBeforeRequest.push(
        ...sends.mock.calls.map(({ arguments: [message] }) =>
          String(record(message.details)["id"]),
        ),
      );
    }
    const body = JSON.stringify(messages);
    requests.push(outputs.flatMap((output, index) => (body.includes(output) ? [index] : [])));
    return fauxAssistantMessage("Received.");
  };
  faux.setResponses([
    listRuns(),
    async () => {
      for (const output of outputs.slice(1)) {
        await inspect(finish(output).launch.id);
      }
      assert.equal(sends.mock.callCount(), 1, "the old context did not admit another report");
      return fauxAssistantMessage("Checkpoint.");
    },
    capture,
    capture,
    capture,
  ]);
  await session.prompt(oldPrompt);
  await session.waitForIdle();
  const hasGate = gates.includes(true);
  assert.deepEqual(admittedAtCommit, hasGate ? ["report-1"] : ["report-1", "report-2"]);
  assert.deepEqual(admittedBeforeRequest, ["report-1", "report-2"]);
  // The host may have selected report-1 before the checkpoint. Only hosts that
  // re-poll in all mode also include report-2 on that first request.
  assert.equal(requests[0]?.[0], 0);
  if (steeringMode === "one-at-a-time") {
    assert.deepEqual(requests[0], [0]);
  } else if (hasGate || previews.includes(true)) {
    assert.deepEqual(requests[0], [0, 1]);
  }
  assert.ok(requests.some((request) => request.includes(1)));
  assert.deepEqual(requests.at(-1), [0, 1, 2]);
  assert.deepEqual(
    branchCompletionEntries(sessionManager).map((entry) => [
      record(entry.details)["id"],
      record(record(entry.details)["page"])["truncated"],
    ]),
    [
      ["report-1", false],
      ["report-2", false],
      ["report-3", false],
    ],
  );
}

nodeTest(
  "a checkpoint prices earlier queued reports and respects Pi's steering mode",
  async (t) => {
    await t.test("all", (subtest) => checkPendingReport(subtest, "all"));
    await t.test("one at a time", (subtest) => checkPendingReport(subtest, "one-at-a-time"));
  },
);

nodeTest("late routed request preflight admits a report at its automatic commit", async (t) => {
  let continued = false;
  let admittedAtCommit = 0;
  let admittedBeforeRequest = 0;
  let reportId = "";
  const gates: boolean[] = [];
  const previews: boolean[] = [];
  const output = "Child completed during routed preflight.";
  const requests: boolean[] = [];
  const attached = await createAttachedDeliverySession(t, {
    settings: rolloverSettings,
    configure(pi) {
      agents(pi);
      pi.registerVirtualModel({
        provider: "fixture-router",
        id: "route",
        name: "Fixture router",
        contextWindow: 128_000,
        maxTokens: 16_000,
        route: () => ({ model: attached.faux.getModel(), thinkingLevel: "off" }),
      });
      pi.registerTool({
        name: "grow",
        label: "grow",
        description: "Grow the routed model's context between requests.",
        parameters: { type: "object", properties: {} },
        execute: async () => ({
          content: [{ type: "text", text: "Tool result. ".padEnd(16 * KiB, "x") }],
          details: {},
        }),
      });
      pi.on("turn_start", ({ turnIndex }) => {
        continued ||= turnIndex > 0;
      });
      pi.on("session_compact", (event) => {
        assert.equal(event.reason, "threshold");
        gates.push(hasBeforeRequest(event));
        previews.push("pendingMessages" in event);
        assert.equal(continued, true, "this cut ran after the next steering selection");
        admittedAtCommit = sends.mock.callCount();
      });
    },
  });
  const { session, faux, finish, inspect, sessionManager } = attached;
  const sends = t.mock.method(attached.pi, "sendMessage");
  const route = session.modelRuntime.getModel("fixture-router", "route");
  assert.ok(route);
  await session.setModel(route);
  const capture = ({ messages }: TranscriptContext) => {
    if (requests.length === 0) {
      admittedBeforeRequest = sends.mock.callCount();
    }
    requests.push(JSON.stringify(messages).includes(output));
    return fauxAssistantMessage("Finished.");
  };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("grow", {}), { stopReason: "toolUse" }),
    async () => {
      reportId = finish(output).launch.id;
      await inspect(reportId);
      assert.equal(sends.mock.callCount(), 0);
      return fauxAssistantMessage("Routed checkpoint.");
    },
    capture,
    capture,
  ]);
  await session.prompt("Read the data. ".padEnd(48 * KiB, "x"));
  await session.waitForIdle();
  const hasGate = gates.includes(true);
  assert.equal(admittedAtCommit, hasGate ? 0 : 1);
  assert.equal(
    admittedBeforeRequest,
    1,
    "the report was queued before releasing request preflight",
  );
  if (hasGate || previews.includes(true)) {
    assert.equal(requests[0], true);
  }
  assert.equal(requests.at(-1), true);
  assert.deepEqual(completionReceiptIds(sessionManager), [reportId]);
});

nodeTest("the first owed request can take reports from pre-prompt and post-run cuts", async (t) => {
  for (const mode of ["pre-prompt", "post-run follow-up", "post-run steer", "terminal"] as const) {
    await t.test(mode, async (subtest) => {
      const output = `Child completed during ${mode}.`;
      const input = "Existing owner input.";
      const requests: { seen: boolean; input: boolean }[] = [];
      const starts: string[] = [];
      const gates: boolean[] = [];
      let steeredBeforeRequest: unknown[] = [];
      let id = "";
      const { session, faux, pi, finish, inspect, sessionManager } =
        await createAttachedDeliverySession(subtest, {
          settings: { ...rolloverSettings, steeringMode: "all" },
          configure(ext) {
            agents(ext);
            ext.on("before_agent_start", ({ messageType }) => {
              starts.push(messageType);
            });
            ext.on("session_compact", (event) => {
              gates.push(hasBeforeRequest(event));
            });
          },
        });
      const sends = subtest.mock.method(pi, "sendMessage");
      if (mode === "pre-prompt") {
        await seedOldContext({ session, faux });
      }
      const capture = ({ messages }: TranscriptContext) => {
        if (requests.length === 0) {
          steeredBeforeRequest = sends.mock.calls.flatMap(({ arguments: [message, options] }) =>
            options?.deliverAs === "steer" ? [record(message.details)["id"]] : [],
          );
        }
        const body = JSON.stringify(messages);
        requests.push({ seen: body.includes(output), input: body.includes(input) });
        return fauxAssistantMessage("Finished.");
      };
      faux.setResponses([
        ...(mode === "pre-prompt" ? [] : [fauxAssistantMessage("Finished initial turn.")]),
        async () => {
          id = finish(output).launch.id;
          await inspect(id);
          if (mode === "post-run follow-up" || mode === "post-run steer") {
            await session.prompt(input, {
              streamingBehavior: mode === "post-run steer" ? "steer" : "followUp",
            });
          }
          return fauxAssistantMessage("Checkpoint.");
        },
        capture,
        capture,
      ]);
      await session.prompt(mode === "pre-prompt" ? input : oldPrompt);
      await session.waitForIdle();
      // A continuation seeded by drained steering can skip Pi's initial poll.
      assert.deepEqual(requests.at(-1), { seen: true, input: mode !== "terminal" });
      if (mode === "post-run steer" && !gates.includes(true)) {
        assert.ok(requests.length <= 2);
        assert.equal(requests[0]?.input, true, "the original steer keeps priority");
        assert.deepEqual(steeredBeforeRequest, [id], "the report was submitted before dispatch");
      } else {
        assert.equal(requests.length, 1);
      }
      const expectedStarts = ["user"];
      if (mode === "pre-prompt") {
        expectedStarts.push("user");
      } else if (mode === "terminal") {
        expectedStarts.push("custom");
      }
      assert.deepEqual(
        starts,
        expectedStarts,
        "a native continuation keeps its input, and a terminal cut still wakes from idle",
      );
      assert.notEqual(id, "");
      assert.deepEqual(completionReceiptIds(sessionManager), [id]);
    });
  }
});

nodeTest(
  "Stop around a threshold commit does not resume the cancelled generation",
  { timeout: 5_000 },
  async (t) => {
    for (const stage of ["summarizing", "committed"] as const) {
      await t.test(stage, async (subtest) => {
        const blocked = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const output = `Report published while ${stage}.`;
        const requests: string[] = [];
        const starts: string[] = [];
        let id = "";
        let sendsAtCommit = 0;
        const gates: boolean[] = [];
        const { session, pi, faux, finish, inspect, sessionManager } =
          await createAttachedDeliverySession(subtest, {
            settings: rolloverSettings,
            configure(ext) {
              agents(ext);
              ext.on("before_agent_start", ({ messageType }) => {
                starts.push(messageType);
              });
              ext.on("session_compact", async (event) => {
                gates.push(hasBeforeRequest(event));
                sendsAtCommit = sends.mock.callCount();
                if (stage === "committed") {
                  blocked.resolve(undefined);
                  await release.promise;
                }
              });
            },
          });
        const sends = subtest.mock.method(pi, "sendMessage");
        const capture: Parameters<typeof faux.setResponses>[0][number] = (
          { messages },
          options,
        ) => {
          if (session.isCompacting) {
            return fauxAssistantMessage("Checkpoint before the next run.");
          }
          if (options?.signal?.aborted !== true) {
            requests.push(starts.at(-1) ?? "");
            assert.ok(JSON.stringify(messages).includes(output));
          }
          return fauxAssistantMessage("Received.");
        };
        faux.setResponses([
          listRuns(),
          async () => {
            id = finish(output).launch.id;
            await inspect(id);
            if (stage === "summarizing") {
              blocked.resolve(undefined);
              await release.promise;
            }
            return fauxAssistantMessage("Checkpoint.");
          },
          capture,
          capture,
          capture,
          capture,
        ]);
        const prompting = session.prompt(oldPrompt);
        try {
          await blocked.promise;
          assert.equal(sendsAtCommit, !gates.includes(true) && stage === "committed" ? 1 : 0);
          const stopping = session.abort();
          release.resolve(undefined);
          await stopping;
          await prompting;
          await session.waitForIdle();
          assert.ok(
            requests.every((source) => source === "custom"),
            "Stop prevented any old-run request",
          );
          await session.prompt("Start a new run after Stop.");
          await session.waitForIdle();
          assert.deepEqual(
            completionReceiptIds(sessionManager),
            [id],
            "the saved report is recorded once across Stop and resume",
          );
          assert.equal(sends.mock.callCount(), 1);
        } finally {
          release.resolve(undefined);
          await prompting;
        }
      });
    }
  },
);

nodeTest(
  "an overflow retry does not spend its request budget on reports from the checkpoint",
  async (t) => {
    const output = "Child finished while overflow recovery compacted.";
    const requests: boolean[] = [];
    const compactions: SessionCompactEvent[] = [];
    let id = "";
    const { session, faux, finish, inspect, sessionManager } = await createAttachedDeliverySession(
      t,
      {
        settings: { compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1 } },
        configure(pi) {
          agents(pi);
          pi.on("session_compact", (event) => {
            compactions.push(event);
          });
        },
      },
    );
    const capture = ({ messages }: TranscriptContext) => {
      if (compactions.length === 0) {
        return fauxAssistantMessage("Retained turn summary.");
      }
      requests.push(JSON.stringify(messages).includes(output));
      return fauxAssistantMessage("Recovered.");
    };
    faux.setResponses([
      fauxAssistantMessage("Seeded."),
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "maximum context length exceeded",
      }),
      async () => {
        id = finish(output).launch.id;
        await inspect(id);
        return fauxAssistantMessage("Overflow checkpoint.");
      },
      capture,
      capture,
      capture,
    ]);
    await session.prompt("Seed context to compact.");
    await session.prompt("Recover from an overflow.");
    await session.waitForIdle();
    assert.deepEqual(
      compactions.map(({ reason, willRetry }) => [reason, willRetry]),
      [["overflow", true]],
    );
    assert.deepEqual(requests, [false, true]);
    assert.deepEqual(completionReceiptIds(sessionManager), [id]);
  },
);

nodeTest(
  "awaited session_compact and turn_start observers keep FIFO input ahead of ready child reports",
  { timeout: 5_000 },
  async (t) => {
    for (const observer of ["session_compact", "turn_start"] as const) {
      await t.test(observer, async (subtest) => {
        const prior = "PRIOR_STEER_MARKER";
        const peer = "LATE_PEER_CORRECTION";
        const owner = "LATE_OWNER_CORRECTION";
        const childOutput = `CHILD_OUTPUT_${observer}`;
        const gates: boolean[] = [];
        let compacted = false;
        let childId = "";
        let firstRequest: { body: string; unhandled: unknown } | undefined;
        const attached = await createAttachedDeliverySession(subtest, {
          settings: { ...rolloverSettings, steeringMode: "all" },
          configure(pi, { finish }) {
            agents(pi);
            const publishCorrectionAndReport = async () => {
              await Promise.resolve();
              if (observer === "session_compact") {
                pi.sendMessage(
                  { customType: "intercom_message", content: peer, display: true },
                  { deliverAs: "steer", triggerTurn: true },
                );
              }
              await attached.session.prompt(owner, { streamingBehavior: "steer" });
              childId = finish(childOutput).launch.id;
              await attached.inspect(childId);
            };
            pi.on("tool_execution_end", async (event) => {
              if (event.toolName === "agent_runs") {
                await attached.session.prompt(prior, { streamingBehavior: "steer" });
              }
            });
            pi.on("session_compact", async (event) => {
              gates.push(hasBeforeRequest(event));
              compacted = true;
              if (observer === "session_compact") {
                await publishCorrectionAndReport();
              }
            });
            pi.on("turn_start", async () => {
              if (compacted && observer === "turn_start" && childId === "") {
                await publishCorrectionAndReport();
              }
            });
          },
        });
        const { session, faux, sessionManager } = attached;
        const capture = async ({ messages }: TranscriptContext) => {
          if (firstRequest === undefined) {
            const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
            assert.ok(tool);
            const reply = await tool.execute("unhandled-check", { action: "unhandled" });
            firstRequest = {
              body: JSON.stringify(messages),
              unhandled: record(reply.details)["runs"],
            };
          }
          return fauxAssistantMessage("Done.");
        };
        faux.setResponses([
          listRuns(),
          () => fauxAssistantMessage("Checkpoint."),
          capture,
          capture,
        ]);
        await session.prompt(oldPrompt);
        await session.waitForIdle();
        assert.notEqual(childId, "");
        assert.deepEqual(completionReceiptIds(sessionManager), [childId]);
        if (!gates.includes(true)) {
          return;
        }
        assert.ok(firstRequest);
        const { body, unhandled } = firstRequest;
        const priorIdx = body.indexOf(prior);
        const ownerIdx = body.indexOf(owner);
        const childIdx = body.indexOf(childOutput);
        assert.ok(priorIdx >= 0, "first request contains prior steer");
        assert.ok(ownerIdx > priorIdx, "late owner correction follows prior steer in FIFO order");
        if (observer === "session_compact") {
          const peerIdx = body.indexOf(peer);
          assert.ok(
            peerIdx > priorIdx && peerIdx < ownerIdx,
            "late peer message stays in FIFO order between prior and owner steers",
          );
        }
        assert.ok(
          childIdx > ownerIdx,
          "child report reaches the first request after earlier eligible input",
        );
        assert.ok(Array.isArray(unhandled));
        assert.equal(unhandled.length, 1, "first turn sees the delivered report as unhandled");
      });
    }
  },
);
