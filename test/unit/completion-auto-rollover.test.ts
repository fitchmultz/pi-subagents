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

const settings = {
  compaction: { enabled: true, reserveTokens: 114_000, keepRecentTokens: 1 },
};
const oldPrompt = "Prior context. ".padEnd(60 * KiB, "x");

function listRuns() {
  return fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
    stopReason: "toolUse",
  });
}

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
        settings,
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
    const receipts = () =>
      branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]);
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
        sends.mock.calls.map(({ arguments: [, options] }) => [
          options?.deliverAs,
          options?.triggerTurn,
        ]),
        [["steer", true]],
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
  const previews: boolean[] = [];
  const requests: number[][] = [];
  const attached = await createAttachedDeliverySession(t, {
    settings: { ...settings, steeringMode },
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
  assert.deepEqual(admittedAtCommit, ["report-1", "report-2"]);
  // The host may have selected report-1 before the checkpoint. Only hosts that
  // re-poll in all mode also include report-2 on that first request.
  assert.equal(requests[0]?.[0], 0);
  if (steeringMode === "one-at-a-time") {
    assert.deepEqual(requests[0], [0]);
  } else if (previews.includes(true)) {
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
  let admitted = 0;
  let reportId = "";
  const previews: boolean[] = [];
  const output = "Child completed during routed preflight.";
  const requests: boolean[] = [];
  const attached = await createAttachedDeliverySession(t, {
    settings,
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
        previews.push("pendingMessages" in event);
        assert.equal(continued, true, "this cut ran after the next steering selection");
        admitted = sends.mock.callCount();
      });
    },
  });
  const { session, faux, finish, inspect, sessionManager } = attached;
  const sends = t.mock.method(attached.pi, "sendMessage");
  const route = session.modelRuntime.getModel("fixture-router", "route");
  assert.ok(route);
  await session.setModel(route);
  const capture = ({ messages }: TranscriptContext) => {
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
  assert.equal(admitted, 1, "the report was queued before releasing request preflight");
  if (previews.includes(true)) {
    assert.equal(requests[0], true);
  }
  assert.equal(requests.at(-1), true);
  assert.deepEqual(
    branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
    [reportId],
  );
});

nodeTest("the first owed request can take reports from pre-prompt and post-run cuts", async (t) => {
  for (const mode of ["pre-prompt", "post-run follow-up", "post-run steer", "terminal"] as const) {
    await t.test(mode, async (subtest) => {
      const output = `Child completed during ${mode}.`;
      const input = "Existing owner input.";
      const requests: { seen: boolean; input: boolean }[] = [];
      const starts: string[] = [];
      let steeredBeforeRequest: unknown[] = [];
      let id = "";
      const { session, faux, pi, finish, inspect, sessionManager } =
        await createAttachedDeliverySession(subtest, {
          settings,
          configure(ext) {
            agents(ext);
            ext.on("before_agent_start", ({ messageType }) => {
              starts.push(messageType);
            });
          },
        });
      const sends = subtest.mock.method(pi, "sendMessage");
      if (mode === "pre-prompt") {
        session.setAutoCompactionEnabled(false);
        faux.setResponses([fauxAssistantMessage("Seeded.")]);
        await session.prompt(oldPrompt);
        session.setAutoCompactionEnabled(true);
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
      if (mode === "post-run steer") {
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
      assert.deepEqual(
        branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
        [id],
      );
    });
  }
});

nodeTest("a rollover reserves room for input selected for the new request", async (t) => {
  for (const mode of [
    "pre-prompt",
    "pre-prompt batch",
    "during the checkpoint",
    "post-run follow-up",
    "post-run steer",
  ] as const) {
    await t.test(mode, async (subtest) => {
      const input = "A large owner input. ".padEnd(36_000, "u");
      const initial = mode === "pre-prompt batch" ? "Read the added context." : input;
      const prePrompt = mode === "pre-prompt" || mode === "pre-prompt batch";
      const during = mode === "during the checkpoint";
      const output = ["First report.".padEnd(10_700, "a"), "Second report.".padEnd(10_700, "b")];
      const previews: string[] = [];
      let cuts = 0;
      let first: { admitted: unknown[]; cuts: number; containsInput: boolean } | undefined;
      const { session, faux, pi, finish, inspect, sessionManager } =
        await createAttachedDeliverySession(subtest, {
          settings: { ...settings, steeringMode: "all" },
          configure(ext) {
            agents(ext);
            ext.on("before_agent_start", (event) => {
              if (!prePrompt || event.messageType !== "user" || event.prompt !== initial) {
                return;
              }
              event.systemPromptOptions.sections["fixture_update"] = "Changed system context.";
              if (mode === "pre-prompt batch") {
                return {
                  message: { customType: "startup-context", content: input, display: false },
                };
              }
              return;
            });
            ext.on("session_compact", (event) => {
              cuts++;
              if (during && "pendingMessages" in event) {
                previews.push(event.type);
              }
            });
            ext.on("agent_start", (event) => {
              if (!during && cuts > 0 && "pendingMessages" in event) {
                previews.push(event.type);
              }
            });
          },
        });
      if (prePrompt) {
        session.setAutoCompactionEnabled(false);
        faux.setResponses([fauxAssistantMessage("Old context seeded.")]);
        await session.prompt(oldPrompt);
        session.setAutoCompactionEnabled(true);
      }
      const sends = subtest.mock.method(pi, "sendMessage");
      const capture = ({ messages }: TranscriptContext) => {
        if (session.isCompacting) {
          return fauxAssistantMessage("Another checkpoint.");
        }
        first ??= {
          cuts,
          admitted: sends.mock.calls.map(
            ({ arguments: [message] }) => record(message.details)["id"],
          ),
          containsInput: JSON.stringify(messages).includes(input),
        };
        return fauxAssistantMessage("Continued.");
      };
      const checkpoint = async () => {
        if (!prePrompt) {
          await session.prompt(input, {
            streamingBehavior: mode === "post-run follow-up" ? "followUp" : "steer",
          });
        }
        for (const report of output) {
          await inspect(finish(report).launch.id);
        }
        return fauxAssistantMessage("Checkpoint.");
      };
      const responses = [checkpoint, capture, capture, capture, capture];
      if (during) {
        faux.setResponses([listRuns(), ...responses]);
      } else if (prePrompt) {
        faux.setResponses(responses);
      } else {
        faux.setResponses([fauxAssistantMessage("Original turn complete."), ...responses]);
      }
      await session.prompt(prePrompt ? initial : oldPrompt);
      await session.waitForIdle();
      assert.deepEqual(
        branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
        ["report-1", "report-2"],
      );
      if (previews.length === 0 && (during || mode === "pre-prompt batch")) {
        assert.equal(first?.containsInput, true);
        assert.equal(first.admitted[0], "report-1");
        return;
      }
      assert.deepEqual(first, { cuts: 1, admitted: ["report-1"], containsInput: true });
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
        const { session, pi, faux, finish, inspect, sessionManager } =
          await createAttachedDeliverySession(subtest, {
            settings,
            configure(ext) {
              agents(ext);
              ext.on("before_agent_start", ({ messageType }) => {
                starts.push(messageType);
              });
              ext.on("session_compact", async () => {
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
          assert.equal(sendsAtCommit, stage === "committed" ? 1 : 0);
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
            branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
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
    assert.deepEqual(
      branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
      [id],
    );
  },
);
