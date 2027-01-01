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

function hasBeforeRequest(event: SessionCompactEvent): boolean {
  return "beforeRequest" in event && typeof event.beforeRequest === "function";
}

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
  const admittedBeforeRequest: string[] = [];
  const gates: boolean[] = [];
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
        gates.push("beforeRequest" in event && typeof event.beforeRequest === "function");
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
        gates.push("beforeRequest" in event && typeof event.beforeRequest === "function");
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
      const gates: boolean[] = [];
      let steeredBeforeRequest: unknown[] = [];
      let id = "";
      const { session, faux, pi, finish, inspect, sessionManager } =
        await createAttachedDeliverySession(subtest, {
          settings: { ...settings, steeringMode: "all" },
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
        const gates: boolean[] = [];
        const { session, pi, faux, finish, inspect, sessionManager } =
          await createAttachedDeliverySession(subtest, {
            settings,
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
        let unhandledAtFirstRequest: Record<string, unknown> | undefined;
        const firstRequestTexts: string[] = [];
        const attached = await createAttachedDeliverySession(subtest, {
          settings: { ...settings, steeringMode: "all" },
          configure(pi, { finish }) {
            agents(pi);
            pi.on("tool_execution_end", async (event) => {
              if (event.toolName === "agent_runs") {
                await attached.session.prompt(prior, { streamingBehavior: "steer" });
              }
            });
            pi.on("session_compact", async (event) => {
              gates.push(hasBeforeRequest(event));
              compacted = true;
              if (observer !== "session_compact") {
                return;
              }
              await Promise.resolve();
              pi.sendMessage(
                { customType: "intercom_message", content: peer, display: true },
                { deliverAs: "steer", triggerTurn: true },
              );
              await attached.session.prompt(owner, { streamingBehavior: "steer" });
              childId = finish(childOutput).launch.id;
              await attached.inspect(childId);
            });
            pi.on("turn_start", async () => {
              if (!compacted || observer !== "turn_start" || childId !== "") {
                return;
              }
              await Promise.resolve();
              await attached.session.prompt(owner, { streamingBehavior: "steer" });
              childId = finish(childOutput).launch.id;
              await attached.inspect(childId);
            });
          },
        });
        const { session, faux, sessionManager } = attached;
        const callUnhandled = async (): Promise<Record<string, unknown>> => {
          const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
          assert.ok(tool);
          const reply = await tool.execute("unhandled-check", { action: "unhandled" });
          return record(reply.details);
        };
        const capture = async ({ messages }: TranscriptContext) => {
          if (firstRequestTexts.length === 0) {
            firstRequestTexts.push(JSON.stringify(messages));
            unhandledAtFirstRequest = await callUnhandled();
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
        assert.deepEqual(
          branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
          [childId],
        );
        if (!gates.includes(true)) {
          return;
        }
        const [body] = firstRequestTexts;
        assert.ok(body !== undefined);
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
        const unhandledRuns = record(unhandledAtFirstRequest)["runs"];
        assert.ok(Array.isArray(unhandledRuns));
        assert.equal(unhandledRuns.length, 1, "first turn sees the delivered report as unhandled");
      });
    }
  },
);

nodeTest(
  "a late peer correction during session_compact is priced before child report admission",
  { timeout: 5_000 },
  async (t) => {
    const gates: boolean[] = [];
    let firstRequest = "";
    const attached = await createAttachedDeliverySession(t, {
      settings: { ...settings, steeringMode: "all" },
      configure(pi, { finish }) {
        agents(pi);
        pi.registerTool({
          name: "work",
          label: "work",
          description: "Fill context and finish an initial report.",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            await attached.inspect(finish("1".repeat(40 * KiB)).launch.id);
            return {
              content: [{ type: "text", text: "Tool. ".padEnd(60 * KiB, "t") }],
              details: {},
            };
          },
        });
        pi.on("session_compact", async (event) => {
          gates.push(hasBeforeRequest(event));
          pi.sendMessage(
            {
              customType: "intercom_message",
              content: "LATEPEER".padEnd(40_000, "p"),
              display: true,
            },
            { deliverAs: "steer", triggerTurn: true },
          );
          await attached.inspect(finish("2".repeat(40 * KiB)).launch.id);
        });
      },
    });
    const { session, faux, sessionManager } = attached;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Checkpoint."),
      ({ messages }) => {
        firstRequest = JSON.stringify(messages);
        return fauxAssistantMessage("Continued.");
      },
      fauxAssistantMessage("Final."),
    ]);
    await session.prompt("Go");
    await session.waitForIdle();
    assert.deepEqual(
      branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
      ["report-1", "report-2"],
    );
    if (!gates.includes(true)) {
      return;
    }
    assert.ok(firstRequest.includes("LATEPEER"), "late peer message reaches the first request");
    assert.ok(firstRequest.includes("Agent run report-1:"));
    assert.equal(
      firstRequest.includes("Agent run report-2:"),
      false,
      "pricing the late peer correction prevents overcommitting report-2",
    );
  },
);

nodeTest(
  "queued and retained video are priced against the active model before admitting reports",
  { timeout: 5_000 },
  async (t) => {
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      t.skip("requires Fitch Pi video input");
      return;
    }
    for (const timing of ["ordinary turn", "unknown draft", "retained at admission"] as const) {
      await t.test(timing, (subtest) => checkVideoBudget(subtest, timing));
    }
  },
);

async function checkVideoBudget(
  t: TestContext,
  timing: "ordinary turn" | "unknown draft" | "retained at admission",
) {
  const queued = timing !== "retained at admission";
  const gates: boolean[] = [];
  const videoInput: ("text" | "image")[] = ["text"];
  Reflect.set(videoInput, 1, "video");
  const videoModel = {
    id: "gemini-4-carbon",
    name: "gemini-4-carbon",
    contextWindow: 150_000,
    maxTokens: 8_192,
    input: videoInput,
  };
  const videoBlock = { type: "text" as const, text: "" };
  Reflect.set(videoBlock, "type", "video");
  Reflect.set(videoBlock, "data", "dmlkZW8=");
  Reflect.set(videoBlock, "mimeType", "video/mp4");
  Reflect.set(videoBlock, "options", {
    startSec: 0,
    endSec: 16,
    fps: 24,
    resolution: "high",
    layers: ["frames"],
    processing: "static",
  });
  const attached = await createAttachedDeliverySession(t, {
    providerOptions: { models: [videoModel] },
    settings: {
      compaction: { enabled: true, reserveTokens: 30_000, keepRecentTokens: 20_000 },
      steeringMode: "all",
    },
    configure(pi, { finish }) {
      pi.on("session_before_compact", ({ preparation }) => ({
        compaction: {
          summary: "checkpoint",
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      }));
      if (timing === "unknown draft") {
        pi.on("turn_end", (event, ctx) => {
          if (!event.toolResults.some(({ toolName }) => toolName === "read_clip")) {
            return;
          }
          pi.events.emit("pi-posthorse:steering-budget", {
            type: "turn_end",
            sessionId: ctx.sessionManager.getSessionId(),
            boundary: "explicit",
          });
          return {
            entries: [{ type: "compaction", summary: "Explicit reset.", firstKeptEntryId: null }],
          };
        });
      }
      agents(pi);
      pi.registerTool({
        name: "read_clip",
        label: "read_clip",
        description: "Adds a high-resolution video clip.",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          if (queued) {
            pi.sendMessage(
              { customType: "peer-clip", content: [videoBlock], display: true },
              { deliverAs: "steer", triggerTurn: true },
            );
          }
          return {
            content: queued ? [{ type: "text", text: "Clip queued." }] : [videoBlock],
            details: {},
          };
        },
      });
      pi.on("turn_end", async (event) => {
        if (queued && event.toolResults.some(({ toolName }) => toolName === "read_clip")) {
          await attached.inspect(finish("Queued report. ".padEnd(60 * KiB, "a")).launch.id);
        }
      });
      pi.on("session_compact", async (event) => {
        gates.push(hasBeforeRequest(event));
        if (!queued) {
          await attached.inspect(finish("LATE-1-".padEnd(60 * KiB, "a")).launch.id);
          await attached.inspect(finish("LATE-2-".padEnd(60 * KiB, "b")).launch.id);
        }
      });
    },
  });
  const { session, faux, sessionManager } = attached;
  let firstRequest = "";
  faux.setResponses([
    ...(queued ? [] : [fauxAssistantMessage("Old answer.")]),
    fauxAssistantMessage(fauxToolCall("read_clip", {}), { stopReason: "toolUse" }),
    ({ messages }) => {
      firstRequest = JSON.stringify(messages);
      return fauxAssistantMessage("Done.");
    },
    fauxAssistantMessage("Final."),
  ]);
  if (!queued) {
    await session.prompt("old history".repeat(6_000));
  }
  await session.prompt(queued ? "old history ".repeat(5_000) : "inspect the clip");
  await session.waitForIdle();
  if (!queued && !gates.includes(true)) {
    return;
  }
  const entries = branchCompletionEntries(sessionManager);
  const firstEntry = entries.find((entry) => record(entry.details)["id"] === "report-1");
  assert.ok(firstEntry);
  if (timing === "ordinary turn") {
    const branch = sessionManager.getBranch();
    const cut = branch.findIndex(({ type }) => type === "compaction");
    assert.ok(
      cut >= 0 && cut < branch.findIndex(({ id }) => id === firstEntry.id),
      "the report waits for the media cut",
    );
  }
  assert.equal(
    record(record(firstEntry.details)["page"])["truncated"],
    true,
    "the active model's video cost caps the first report instead of admitting 60 KiB whole",
  );
  if (!queued) {
    assert.equal(
      firstRequest.includes("Agent run report-2:"),
      false,
      "the second 60 KiB report is deferred while retained video occupies the window",
    );
  }
}

nodeTest(
  "repeated threshold cuts do not reset hasReports or spend a second progress floor",
  { timeout: 5_000 },
  async (t) => {
    for (const steeringMode of ["one-at-a-time", "all"] as const) {
      await t.test(steeringMode, async (subtest) => {
        let cuts = 0;
        let admittedBeforeFirstRequest: unknown[] = [];
        const attached = await createAttachedDeliverySession(subtest, {
          settings: { ...settings, steeringMode },
          configure(pi, { finish }) {
            agents(pi);
            pi.on("session_compact", () => {
              cuts++;
            });
            pi.registerVirtualModel({
              provider: "fixture-router",
              id: "route",
              name: "Router",
              contextWindow: 128_000,
              maxTokens: 16_000,
              route: () => ({ model: attached.faux.getModel(), thinkingLevel: "off" }),
            });
            pi.registerTool({
              name: "work",
              label: "work",
              description: "Queue large owner steer and two 40 KiB reports.",
              parameters: { type: "object", properties: {} },
              execute: async () => {
                await attached.session.prompt("O".repeat(56_000), { streamingBehavior: "steer" });
                await attached.inspect(finish("1".repeat(40 * KiB)).launch.id);
                await attached.inspect(finish("2".repeat(40 * KiB)).launch.id);
                return {
                  content: [{ type: "text", text: "Tool. ".padEnd(60 * KiB, "t") }],
                  details: {},
                };
              },
            });
          },
        });
        const { session, faux, pi, sessionManager } = attached;
        const sends = subtest.mock.method(pi, "sendMessage");
        const route = session.modelRuntime.getModel("fixture-router", "route");
        assert.ok(route);
        await session.setModel(route);
        let sawPostCutRequest = false;
        const capture = () => {
          if (session.isCompacting) {
            return fauxAssistantMessage(`Summary ${cuts + 1}.`);
          }
          if (!sawPostCutRequest) {
            sawPostCutRequest = true;
            admittedBeforeFirstRequest = sends.mock.calls.map(
              ({ arguments: [message] }) => record(message.details)["id"],
            );
          }
          return fauxAssistantMessage("Continued.");
        };
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }),
          capture,
          capture,
          capture,
          capture,
          capture,
        ]);
        await session.prompt("Go");
        await session.waitForIdle();
        assert.ok(cuts >= 1, "virtual preflight triggered a threshold cut with report-1 live");
        assert.deepEqual(
          admittedBeforeFirstRequest,
          ["report-1"],
          "preflight threshold cuts preserve hasReports and do not admit a second 32 KiB floor",
        );
        assert.deepEqual(
          branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
          ["report-1", "report-2"],
        );
      });
    }
  },
);

nodeTest(
  "report debit is released once the assistant that consumed it is journaled",
  { timeout: 5_000 },
  async (t) => {
    for (const timing of ["ordinary", "compacted"] as const) {
      await t.test(timing, (subtest) => checkConsumedReportDebit(subtest, timing === "compacted"));
    }
  },
);

async function checkConsumedReportDebit(t: TestContext, compacted: boolean) {
  let sendsDuringSecondTool = 0;
  let sendsBeforeAppend = 0;
  let cut = false;
  let secondReport = "";
  const attached = await createAttachedDeliverySession(t, {
    settings: { compaction: { enabled: true, reserveTokens: 96_000, keepRecentTokens: 1 } },
    configure(pi, { finish }) {
      agents(pi);
      const firstReport = async () => {
        await attached.inspect(finish("1".repeat(40 * KiB)).launch.id);
      };
      if (compacted) {
        pi.on("session_before_compact", ({ preparation }) => ({
          compaction: {
            summary: "Checkpoint.",
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
          },
        }));
        pi.on("session_compact", async () => {
          cut = true;
          await firstReport();
        });
      }
      pi.on("message_end", async ({ message }) => {
        if (
          message.role === "assistant" &&
          message.content.some((block) => block.type === "toolCall" && block.name === "emit2")
        ) {
          assert.equal(cut, compacted);
          secondReport = finish("2".repeat(28 * KiB)).launch.id;
          await attached.inspect(secondReport);
          sendsBeforeAppend = sends.mock.callCount();
        }
      });
      pi.registerTool({
        name: "emit1",
        label: "emit1",
        description: "Finish a 40 KiB report.",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          if (!compacted) {
            await firstReport();
          }
          return { content: [{ type: "text", text: "ok1" }], details: {} };
        },
      });
      pi.registerTool({
        name: "emit2",
        label: "emit2",
        description: "Finish a 28 KiB report after assistant usage includes report-1.",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          await attached.inspect(secondReport);
          sendsDuringSecondTool = sends.mock.callCount();
          return { content: [{ type: "text", text: "ok2" }], details: {} };
        },
      });
    },
  });
  const { session, faux, pi } = attached;
  const sends = t.mock.method(pi, "sendMessage");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("emit1", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("emit2", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
    fauxAssistantMessage("Late."),
  ]);
  await session.prompt(compacted ? "A".repeat(150 * KiB) : "Start");
  await session.waitForIdle();
  assert.equal(sendsBeforeAppend, 1, "usage in message_end has not been journaled yet");
  assert.equal(
    sendsDuringSecondTool,
    2,
    "report-2 is admitted immediately without double-charging consumed report-1",
  );
}

nodeTest(
  "a threshold cut releases consumed report debt without granting another progress floor",
  async (t) => {
    for (const prior of ["idle batch", "busy report"] as const) {
      await t.test(prior, async (subtest) => {
        const idle = prior === "idle batch";
        const ready = "NEW_REPORT".padEnd((idle ? 4 : 40) * KiB, "C");
        const cutRequests: string[] = [];
        const compacted: boolean[] = [];
        let reportId = "";
        const attached = await createAttachedDeliverySession(subtest, {
          settings: {
            compaction: { enabled: true, reserveTokens: 92_000, keepRecentTokens: 1 },
            steeringMode: "all",
          },
          configure(pi, { finish }) {
            agents(pi);
            pi.on("session_before_compact", ({ preparation }) => ({
              compaction: {
                summary: "Checkpoint.",
                firstKeptEntryId: preparation.firstKeptEntryId,
                tokensBefore: preparation.tokensBefore,
              },
            }));
            pi.on("session_compact", async (event) => {
              compacted.push(hasBeforeRequest(event));
              if (reportId === "") {
                reportId = finish(ready).launch.id;
                await attached.inspect(reportId);
              }
            });
            pi.registerTool({
              name: "fill",
              label: "fill",
              description: "Grow the context before the next request.",
              parameters: { type: "object", properties: {} },
              execute: async () => ({
                content: [{ type: "text", text: "t".repeat(120 * KiB) }],
                details: {},
              }),
            });
          },
        });
        const { session, faux, pi, finish, inspect, sessionManager } = attached;
        const sends = subtest.mock.method(pi, "sendMessage");
        const firstReport = "First report. ".padEnd(40 * KiB, "a");
        const fill = fauxAssistantMessage(fauxToolCall("fill", {}), { stopReason: "toolUse" });
        const capture = ({ messages }: TranscriptContext) => {
          if (compacted.length > 0) {
            cutRequests.push(JSON.stringify(messages));
          }
          return fauxAssistantMessage("Received.");
        };
        faux.setResponses([
          ...(idle
            ? []
            : [
                async () => {
                  await inspect(finish(firstReport).launch.id);
                  return listRuns();
                },
              ]),
          ({ messages }) => {
            assert.ok(
              JSON.stringify(messages).includes(firstReport),
              "the assistant sees the earlier report before the cut",
            );
            return fill;
          },
          capture,
          capture,
          capture,
        ]);
        if (idle) {
          const first = finish(firstReport).launch.id;
          finish("Last report in the idle batch.");
          await inspect(first);
          assert.equal(sends.mock.calls[0]?.arguments[1]?.triggerTurn, false);
        } else {
          await session.prompt("Go");
        }
        await session.waitForIdle();
        assert.ok(compacted.length > 0);
        assert.notEqual(reportId, "");
        if (compacted.includes(true)) {
          assert.ok(cutRequests[0] !== undefined);
          assert.equal(cutRequests[0].includes(`Agent run ${reportId}:`), idle);
        }
        const receipts = branchCompletionEntries(sessionManager);
        assert.equal(
          receipts.filter((entry) => record(entry.details)["id"] === reportId).length,
          1,
        );
      });
    }
  },
);

nodeTest(
  "one-at-a-time rebase keeps a queued report behind an earlier owner steer charged",
  async (t) => {
    const dispatches: number[] = [];
    const attached = await createAttachedDeliverySession(t, {
      settings: {
        compaction: { enabled: true, reserveTokens: 102_000, keepRecentTokens: 1 },
        steeringMode: "one-at-a-time",
      },
      configure(pi, { finish }) {
        agents(pi);
        pi.registerTool({
          name: "queue_reports",
          label: "queue_reports",
          description: "Queue child reports behind the owner correction.",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            await attached.session.prompt("Owner correction.", { streamingBehavior: "steer" });
            await attached.inspect(finish("a".repeat(40 * KiB)).launch.id);
            await attached.inspect(finish("b".repeat(40 * KiB)).launch.id);
            dispatches.push(sends.mock.callCount());
            return { content: [{ type: "text", text: "Queued." }], details: {} };
          },
        });
        pi.on("turn_end", (event) => {
          if (event.toolResults.some(({ toolName }) => toolName === "queue_reports")) {
            assert.deepEqual(
              event.context.pendingMessages.map(({ role }) => role),
              ["user"],
            );
            dispatches.push(sends.mock.callCount());
          }
        });
      },
    });
    const { session, faux, pi, sessionManager } = attached;
    const sends = t.mock.method(pi, "sendMessage");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("queue_reports", {}), { stopReason: "toolUse" }),
      ...Array.from({ length: 4 }, () => fauxAssistantMessage("Received.")),
    ]);
    await session.prompt("Go.");
    await session.waitForIdle();
    assert.deepEqual(dispatches, [1, 1]);
    assert.deepEqual(
      branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
      ["report-1", "report-2"],
    );
  },
);

nodeTest(
  "ordinary turn_end prices queued owner and peer steers before admitting a report",
  { timeout: 5_000 },
  async (t) => {
    let firstFollowupHasReport = false;
    const attached = await createAttachedDeliverySession(t, {
      settings: {
        compaction: { enabled: true, reserveTokens: 92_000, keepRecentTokens: 30_000 },
        steeringMode: "all",
      },
      configure(pi, { finish }) {
        agents(pi);
        pi.registerTool({
          name: "work",
          label: "work",
          description: "Queue large owner and peer steers.",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            await attached.session.prompt("U".repeat(80_000), { streamingBehavior: "steer" });
            pi.sendMessage(
              { customType: "intercom_message", content: "P".repeat(60_000), display: true },
              { deliverAs: "steer", triggerTurn: true },
            );
            return { content: [{ type: "text", text: "S".repeat(40_000) }], details: {} };
          },
        });
        pi.on("turn_end", async (event) => {
          if (event.toolResults.length > 0) {
            await attached.inspect(finish("1".repeat(40 * KiB)).launch.id);
          }
        });
      },
    });
    const { session, faux, sessionManager } = attached;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }),
      ({ messages }) => {
        firstFollowupHasReport = JSON.stringify(messages).includes("Agent run report-1:");
        return fauxAssistantMessage("Done.");
      },
      fauxAssistantMessage("Final."),
    ]);
    await session.prompt("Go");
    await session.waitForIdle();
    assert.equal(
      firstFollowupHasReport,
      false,
      "queued owner and peer steers push the turn over threshold so report-1 defers",
    );
    assert.deepEqual(
      branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]),
      ["report-1"],
    );
  },
);
