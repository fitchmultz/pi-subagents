import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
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
  keepCheckpointTail,
  listRuns,
  oldPrompt,
  rolloverSettings,
  seedOldContext,
} from "../support/completion-rollover.ts";

function captureRequests(answer: string) {
  const requests: string[] = [];
  return {
    respond: ({ messages }: TranscriptContext) => {
      requests.push(JSON.stringify(messages));
      return fauxAssistantMessage(answer);
    },
    first() {
      const request = requests[0];
      assert.ok(request !== undefined, "the provider received a request");
      return request;
    },
  };
}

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
      const observations = { hasPreview: false, cuts: 0 };
      let first: { admitted: unknown[]; cuts: number; containsInput: boolean } | undefined;
      const { session, faux, pi, finish, inspect, sessionManager } =
        await createAttachedDeliverySession(subtest, {
          settings: { ...rolloverSettings, steeringMode: "all" },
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
              observations.cuts++;
              observations.hasPreview ||= during && "pendingMessages" in event;
            });
            ext.on("agent_start", (event) => {
              observations.hasPreview ||=
                !during && observations.cuts > 0 && "pendingMessages" in event;
            });
          },
        });
      if (prePrompt) {
        await seedOldContext({ session, faux });
      }
      const sends = subtest.mock.method(pi, "sendMessage");
      const capture = ({ messages }: TranscriptContext) => {
        if (session.isCompacting) {
          return fauxAssistantMessage("Another checkpoint.");
        }
        first ??= {
          cuts: observations.cuts,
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
      assert.deepEqual(completionReceiptIds(sessionManager), ["report-1", "report-2"]);
      if (!observations.hasPreview && (during || mode === "pre-prompt batch")) {
        assert.equal(first?.containsInput, true);
        assert.equal(first.admitted[0], "report-1");
        return;
      }
      assert.deepEqual(first, { cuts: 1, admitted: ["report-1"], containsInput: true });
    });
  }
});

nodeTest(
  "a late peer correction during session_compact is priced before child report admission",
  { timeout: 5_000 },
  async (t) => {
    const gates: boolean[] = [];
    const requests = captureRequests("Continued.");
    const attached = await createAttachedDeliverySession(t, {
      settings: { ...rolloverSettings, steeringMode: "all" },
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
      requests.respond,
      fauxAssistantMessage("Final."),
    ]);
    await session.prompt("Go");
    await session.waitForIdle();
    assert.deepEqual(completionReceiptIds(sessionManager), ["report-1", "report-2"]);
    if (!gates.includes(true)) {
      return;
    }
    const firstRequest = requests.first();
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
      keepCheckpointTail(pi);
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
  const requests = captureRequests("Done.");
  faux.setResponses([
    ...(queued ? [] : [fauxAssistantMessage("Old answer.")]),
    fauxAssistantMessage(fauxToolCall("read_clip", {}), { stopReason: "toolUse" }),
    requests.respond,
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
      requests.first().includes("Agent run report-2:"),
      false,
      "the second 60 KiB report is deferred while retained video occupies the window",
    );
  }
}

nodeTest(
  "a routed threshold cut does not grant a second progress allowance",
  { timeout: 5_000 },
  async (t) => {
    for (const steeringMode of ["one-at-a-time", "all"] as const) {
      await t.test(steeringMode, async (subtest) => {
        let cuts = 0;
        let admittedBeforeFirstRequest: unknown[] = [];
        const attached = await createAttachedDeliverySession(subtest, {
          settings: { ...rolloverSettings, steeringMode },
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
          "threshold preflight does not admit another 32 KiB report as progress",
        );
        assert.deepEqual(completionReceiptIds(sessionManager), ["report-1", "report-2"]);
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
        keepCheckpointTail(pi);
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
        const requests = captureRequests("Received.");
        const compacted: boolean[] = [];
        let reportId = "";
        const attached = await createAttachedDeliverySession(subtest, {
          settings: {
            compaction: { enabled: true, reserveTokens: 92_000, keepRecentTokens: 1 },
            steeringMode: "all",
          },
          configure(pi, { finish }) {
            agents(pi);
            keepCheckpointTail(pi);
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
          requests.respond,
          requests.respond,
          requests.respond,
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
          assert.equal(requests.first().includes(`Agent run ${reportId}:`), idle);
        }
        assert.deepEqual(
          completionReceiptIds(sessionManager).filter((id) => id === reportId),
          [reportId],
        );
      });
    }
  },
);

nodeTest(
  "one-at-a-time reserves room for a report queued behind an earlier owner steer",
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
    assert.deepEqual(completionReceiptIds(sessionManager), ["report-1", "report-2"]);
  },
);

nodeTest(
  "ordinary turn_end prices queued owner and peer steers before admitting a report",
  { timeout: 5_000 },
  async (t) => {
    const requests = captureRequests("Done.");
    const owner = "Owner steer. ".padEnd(80_000, "U");
    const peer = "Peer steer. ".padEnd(60_000, "P");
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
            await attached.session.prompt(owner, { streamingBehavior: "steer" });
            pi.sendMessage(
              { customType: "intercom_message", content: peer, display: true },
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
      requests.respond,
      fauxAssistantMessage("Final."),
    ]);
    await session.prompt("Go");
    await session.waitForIdle();
    const first = requests.first();
    assert.ok(first.includes(owner));
    assert.ok(first.includes(peer));
    assert.ok(
      !first.includes("Agent run report-1:"),
      "queued owner and peer steers push the turn over threshold so report-1 defers",
    );
    assert.deepEqual(completionReceiptIds(sessionManager), ["report-1"]);
  },
);
