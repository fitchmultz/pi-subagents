import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createEventBus, SessionManager, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { record } from "../support/assertions.ts";
import {
  branchCompletionEntries,
  createAttachedDeliverySession,
  KiB,
} from "../support/completion-delivery.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const channel = "pi-posthorse:steering-budget";
const standardCompaction = {
  compaction: { enabled: true, reserveTokens: 64_000, keepRecentTokens: 30_000 },
};

nodeTest("ordinary delivery releases consumed bytes without Posthorse", async (t) => {
  const { session, faux, finish, inspect } = await createAttachedDeliverySession(t, {
    settings: standardCompaction,
  });
  const first = "x".repeat(80 * KiB);
  const second = "y".repeat(40 * KiB);
  const inspectTool = () =>
    fauxAssistantMessage(
      fauxToolCall("agent_runs", { action: "inspect", id: "report-1", length: 8 }),
      { stopReason: "toolUse" },
    );
  const seen: boolean[][] = [];
  const capture = ({ messages }: TranscriptContext) => {
    const body = JSON.stringify(messages);
    seen.push([body.includes(first), body.includes(second)]);
  };
  faux.setResponses([
    async () => {
      await inspect(finish(first).launch.id);
      return inspectTool();
    },
    (ctx) => {
      capture(ctx);
      return inspectTool();
    },
    async (ctx) => {
      capture(ctx);
      await inspect(finish(second).launch.id);
      return inspectTool();
    },
    (ctx) => {
      capture(ctx);
      return fauxAssistantMessage("Done.");
    },
    fauxAssistantMessage("Late wake."),
  ]);
  await session.prompt("Read the reports.");
  await session.waitForIdle();
  assert.deepEqual(seen, [
    [true, false],
    [true, false],
    [true, true],
  ]);
});

nodeTest("an ordinary tool turn retries a deferred suffix only if it now fits", async (t) => {
  for (const size of [60, 92]) {
    await t.test(`${size} KiB suffix`, async (subtest) => {
      const { session, faux, finish, inspect } = await createAttachedDeliverySession(subtest, {
        settings: standardCompaction,
        configure(pi) {
          agents(pi);
          pi.registerTool({
            name: "step",
            label: "step",
            description: "Continue without checking on children.",
            parameters: { type: "object", properties: {} },
            execute: async () => ({ content: [{ type: "text", text: "Next." }], details: {} }),
          });
        },
      });
      const first = "x".repeat(80 * KiB);
      const second = "y".repeat(size * KiB);
      const step = () => fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
      const requests: string[] = [];
      const capture = ({ messages }: TranscriptContext) => {
        requests.push(JSON.stringify(messages));
        return requests.length === 1 ? step() : fauxAssistantMessage("Done.");
      };
      faux.setResponses([
        async () => {
          finish(first);
          await inspect(finish(second).launch.id);
          return step();
        },
        capture,
        capture,
        capture,
      ]);
      await session.prompt("Take two steps.");
      await subtest.waitFor(() => assert.equal(requests.length, size === 60 ? 2 : 3));
      await session.waitForIdle();
      const [firstRequest, secondRequest] = requests;
      assert.ok(firstRequest !== undefined && secondRequest !== undefined);
      assert.equal(firstRequest.includes(first), true);
      assert.equal(firstRequest.includes("Agent run report-2:"), false);
      assert.equal(secondRequest.includes("Agent run report-2:"), size === 60);
      assert.equal(secondRequest.includes(second), size === 60);
      assert.equal(requests.at(-1)?.includes("Agent run report-2:"), true);
    });
  }
});

nodeTest("shared-bus rollovers respect both extension orders", async (t) => {
  for (const mode of ["producer first", "subagents first", "native threshold"] as const) {
    await t.test(mode, async (subtest) => {
      const producerFirst = mode === "producer first";
      const eventBus = createEventBus();
      const first = "first\n".padEnd(40 * KiB, "1");
      const second = "second\n".padEnd(20 * KiB, "2");
      const third = "third\n".padEnd(20 * KiB, "3");
      const outputs = [first, second, third];
      const requests: { compactions: string[]; wholeReports: boolean[] }[] = [];
      const { session, faux, agentDir, sessionManager } = await createAttachedDeliverySession(
        subtest,
        {
          eventBus,
          settings: {
            steeringMode: "all",
            compaction: { enabled: true, reserveTokens: 80_000, keepRecentTokens: 1 },
          },
          configure(pi, { sessionManager: manager, finish }) {
            const sessionId = manager.getSessionId();
            if (!producerFirst) {
              agents(pi);
            }
            pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
            let compacted = false;
            pi.on("session_before_compact", ({ preparation }) => {
              if (compacted) {
                pi.appendEntry("rollover-anchor", {});
                const firstKeptEntryId = manager.getLeafId();
                assert.ok(firstKeptEntryId !== null);
                return {
                  compaction: {
                    summary: "Native rollover.",
                    firstKeptEntryId,
                    tokensBefore: preparation.tokensBefore,
                  },
                };
              }
              compacted = true;
              finish(first);
              return {
                compaction: {
                  summary: "First rollover.",
                  firstKeptEntryId: preparation.firstKeptEntryId,
                  tokensBefore: preparation.tokensBefore,
                },
              };
            });
            pi.on("turn_end", (event, ctx) => {
              if (event.outcome !== "completed" || ctx.signal?.aborted === true) {
                return;
              }
              if (event.toolResults.some((result) => result.toolName === "grow")) {
                assert.ok((ctx.getContextUsage()?.tokens ?? 0) > 48_000);
                if (mode === "native threshold") {
                  // With fresh owner input, Posthorse leaves rollover to the next native check.
                  pi.events.emit(channel, { type: "turn_end", sessionId });
                  return;
                }
                pi.events.emit(channel, { type: "turn_end", sessionId, remainingTokens: 32_000 });
                return {
                  entries: [
                    ...event.entries,
                    { type: "compaction", firstKeptEntryId: null, summary: "Eager rollover." },
                  ],
                };
              }
              pi.events.emit(channel, { type: "turn_end", sessionId });
              return;
            });
            if (producerFirst) {
              agents(pi);
            }
            for (const name of ["prime", "grow"]) {
              pi.registerTool({
                name,
                label: name,
                description: "Grow the native context to the compaction threshold.",
                parameters: { type: "object", properties: {} },
                execute: async () => {
                  if (name === "grow") {
                    finish(second);
                    finish(third);
                  } else if (mode === "native threshold") {
                    pi.sendMessage(
                      { customType: "owner-input", content: "Continue.", display: false },
                      { deliverAs: "steer" },
                    );
                  }
                  return {
                    content: [
                      {
                        type: "text" as const,
                        text: "x".repeat(name === "grow" ? 210_000 : 100_000),
                      },
                    ],
                    details: {},
                  };
                },
              });
            }
          },
        },
      );
      const other = await createNativeSessionFixture({
        cwd: process.cwd(),
        agentDir,
        eventBus,
        configure(pi) {
          pi.on("session_start", (_event, ctx) => {
            pi.events.emit(channel, {
              type: "ready",
              sessionId: ctx.sessionManager.getSessionId(),
            });
          });
        },
      });
      subtest.after(other.dispose);
      const tool = (name: string) =>
        fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });
      const receivedAfterFirstCut: boolean[] = [];
      const capture = ({ messages }: TranscriptContext) => {
        requests.push({
          compactions: sessionManager
            .getBranch()
            .flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : [])),
          wholeReports: outputs.map((output) =>
            messages.some((message) => {
              if (message.role !== "user") {
                return false;
              }
              return typeof message.content === "string"
                ? message.content.includes(output)
                : message.content.some(
                    (block) => block.type === "text" && block.text.includes(output),
                  );
            }),
          ),
        });
        return fauxAssistantMessage("Finished.");
      };
      faux.setResponses([
        tool("prime"),
        ({ messages }) => {
          receivedAfterFirstCut.push(
            JSON.stringify(messages).includes(JSON.stringify(first).slice(1, -1)),
          );
          return tool("grow");
        },
        capture,
        capture,
        capture,
      ]);
      await session.prompt("Continue the tool loop. ".repeat(4_500));
      await subtest.waitFor(() => assert.equal(branchCompletionEntries(sessionManager).length, 3));
      await session.waitForIdle();
      const firstCutIncludedReport = receivedAfterFirstCut[0] === true;
      if (mode === "native threshold") {
        assert.deepEqual(
          requests[0],
          {
            compactions: ["First rollover.", "Native rollover."],
            wholeReports: firstCutIncludedReport ? [false, true, true] : [true, false, false],
          },
          "the old window's progress floor must not truncate a report before native compaction",
        );
        if (!firstCutIncludedReport) {
          assert.deepEqual(requests[1]?.wholeReports, [true, true, true]);
        }
      } else {
        assert.equal(firstCutIncludedReport, true);
        assert.deepEqual(
          requests[0],
          {
            compactions: ["First rollover.", "Eager rollover."],
            wholeReports: [false, true, true],
          },
          "the next two reports arrive intact even though the eager cut rolled up the first",
        );
      }
      const entries = branchCompletionEntries(sessionManager);
      assert.deepEqual(
        entries.map((entry) => record(entry.details)["id"]),
        ["report-1", "report-2", "report-3"],
      );
      assert.ok(
        entries.every((entry) => record(record(entry.details)["page"])["truncated"] === false),
      );
    });
  }
});

nodeTest(
  "late ordinary scans use the latest native preview without borrowing a clone's readiness",
  async (t) => {
    for (const mode of [
      "clone",
      "publisher first",
      "publisher last",
      "withdrawn",
      "expanded",
    ] as const) {
      await t.test(mode, async (subtest) => {
        const eventBus = createEventBus();
        const output = "result".padEnd(80 * KiB, "r");
        const large = "x".repeat(180_000);
        const short = "redacted";
        const fits = mode !== "withdrawn" && mode !== "expanded";
        const attached = await createAttachedDeliverySession(subtest, {
          eventBus,
          settings: standardCompaction,
          configure(pi, { sessionManager: manager, finish }) {
            const sessionId = manager.getSessionId();
            const publisher = () => {
              pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
              pi.on("turn_end", (event) => {
                pi.events.emit(channel, {
                  type: "turn_end",
                  sessionId,
                  messageEntryId: event.messageEntryId,
                  ...(event.entries.length === 0
                    ? {}
                    : {
                        withPreview: (price: (view: TurnEndEvent) => void) => price(event),
                      }),
                });
              });
            };
            const edit = () =>
              pi.on("turn_end", (event) => {
                const [targetId] = event.toolResultEntryIds;
                if (targetId === undefined) {
                  return;
                }
                return {
                  entries: [
                    {
                      type: "context_edit",
                      targetId,
                      replacement: {
                        content: [{ type: "text", text: mode === "expanded" ? large : short }],
                      },
                    },
                  ],
                };
              });
            if (mode === "publisher first") {
              publisher();
            }
            if (mode === "withdrawn" || mode === "publisher first") {
              edit();
            }
            if (mode !== "publisher first") {
              agents(pi);
            }
            if (mode === "withdrawn") {
              pi.on("turn_end", () => ({ entries: [] }));
            } else if (mode === "publisher last" || mode === "expanded") {
              edit();
            }
            pi.on("turn_end", async (event) => {
              if (event.toolResults.length === 0) {
                return;
              }
              await attached.inspect(finish(output).launch.id);
            });
            if (mode === "publisher first") {
              agents(pi);
            } else if (mode !== "clone") {
              publisher();
            }
            pi.registerTool({
              name: "read_data",
              label: "read_data",
              description: "Read a tool result before projection.",
              parameters: { type: "object", properties: {} },
              execute: async () => ({
                content: [
                  { type: "text", text: mode === "expanded" || mode === "clone" ? short : large },
                ],
                details: {},
              }),
            });
          },
        });
        const { session, faux, agentDir, sessionManager } = attached;
        if (mode === "clone") {
          const header = sessionManager.getHeader();
          assert.ok(header);
          const clone = SessionManager.inMemory(process.cwd(), undefined, [header]);
          const other = await createNativeSessionFixture({
            cwd: process.cwd(),
            agentDir,
            eventBus,
            sessionManager: clone,
            configure(pi) {
              pi.on("session_start", () =>
                pi.events.emit(channel, {
                  type: "ready",
                  sessionId: clone.getSessionId(),
                  owns: (manager: unknown) => manager === clone,
                }),
              );
            },
          });
          subtest.after(other.dispose);
        }
        const requests: string[] = [];
        const capture = ({ messages }: TranscriptContext) => {
          requests.push(JSON.stringify(messages));
          return fauxAssistantMessage("Done.");
        };
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("read_data", {}), { stopReason: "toolUse" }),
          capture,
          capture,
          capture,
        ]);
        await session.prompt("Read the data.");
        await session.waitForIdle();
        const [firstRequest] = requests;
        assert.ok(firstRequest !== undefined);
        assert.equal(firstRequest.includes(fits ? short : large), true);
        assert.equal(firstRequest.includes("Agent run report-1:"), true);
        assert.equal(firstRequest.includes(output), fits);
        assert.equal(requests.length, 1);
        assert.ok(sessionManager.getBranch().every((entry) => entry.type !== "compaction"));
      });
    }
  },
);

nodeTest(
  "only a matching committed compaction carries its estimate through the next request",
  async (t) => {
    for (const mode of ["marker", "replace before", "replace after"] as const) {
      await t.test(mode, async (subtest) => {
        const output = "q".repeat(80 * KiB);
        const { session, faux, sessionManager, finish, inspect } =
          await createAttachedDeliverySession(subtest, {
            settings: standardCompaction,
            configure(pi) {
              pi.on("turn_end", (event, ctx) => {
                if (event.turnIndex !== 0) {
                  return;
                }
                const summary = mode === "marker" ? "Small." : "s".repeat(150_000);
                pi.events.emit(channel, {
                  type: "turn_end",
                  sessionId: ctx.sessionManager.getSessionId(),
                  messageEntryId: event.messageEntryId,
                  boundary: "explicit",
                  remainingTokens: mode === "marker" ? 60_000 : 22_000,
                  matches: (candidate: string, id: string | null) =>
                    candidate === summary && id === null,
                });
                return { entries: [{ type: "compaction", summary, firstKeptEntryId: null }] };
              });
              if (mode !== "replace before") {
                agents(pi);
              }
              pi.on("turn_end", (event) => {
                if (event.turnIndex !== 0) {
                  return;
                }
                if (mode === "marker") {
                  return {
                    entries: [...event.entries, { type: "custom", customType: "marker", data: {} }],
                  };
                }
                return {
                  entries: [{ type: "compaction", summary: "Small.", firstKeptEntryId: null }],
                };
              });
              if (mode === "replace before") {
                agents(pi);
              }
            },
          });
        const list = () =>
          fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
            stopReason: "toolUse",
          });
        let received = false;
        faux.setResponses([
          list(),
          async () => {
            await inspect(finish(output).launch.id);
            return list();
          },
          ({ messages }) => {
            received = JSON.stringify(messages).includes(output);
            return fauxAssistantMessage("Done.");
          },
        ]);
        await session.prompt("Check the reports.");
        await session.waitForIdle();
        assert.ok(received);
        assert.deepEqual(
          sessionManager
            .getBranch()
            .flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : [])),
          ["Small."],
        );
      });
    }
  },
);

nodeTest("late scans share one draft budget across repeated rollovers", async (t) => {
  for (const producerFirst of [true, false]) {
    await t.test(producerFirst ? "producer first" : "subagents first", async (subtest) => {
      const outputs = ["a", "b", "c"].map((letter) => letter.repeat(40 * KiB));
      const pending = "p".repeat(28 * KiB);
      const unknown = "u".repeat(40 * KiB);
      const settled: boolean[] = [];
      let idle = false;
      const requests: number[][] = [];
      let drafts = 0;
      const publish = async (output: string) => {
        await attached.inspect(attached.finish(output).launch.id);
      };
      const attached = await createAttachedDeliverySession(subtest, {
        settings: { steeringMode: "all", ...standardCompaction },
        configure(pi, { sessionManager: manager }) {
          const sessionId = manager.getSessionId();
          if (!producerFirst) {
            agents(pi);
          }
          pi.on("session_start", () => pi.events.emit(channel, { type: "ready", sessionId }));
          pi.on("turn_end", (event) => {
            if (event.toolResults.some((result) => result.toolName === "grow")) {
              drafts++;
              pi.events.emit(channel, {
                type: "turn_end",
                sessionId,
                boundary: drafts === 2 ? "explicit" : "threshold",
                ...(drafts === 2 ? {} : { remainingTokens: 43_000 }),
              });
              return {
                entries: [
                  ...event.entries,
                  { type: "compaction", firstKeptEntryId: null, summary: `Reset ${drafts}.` },
                ],
              };
            }
            pi.events.emit(channel, { type: "turn_end", sessionId });
            return;
          });
          if (producerFirst) {
            agents(pi);
          }
          pi.registerTool({
            name: "grow",
            label: "grow",
            description: "Fill the old window.",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              if (drafts === 2) {
                await publish(pending);
              }
              return { content: [{ type: "text", text: "x".repeat(270_000) }], details: {} };
            },
          });
          pi.on("turn_end", async (event, ctx) => {
            if (!event.entries.some((entry) => entry.type === "compaction")) {
              return;
            }
            assert.ok((ctx.getContextUsage()?.tokens ?? 0) > 64_000);
            if (drafts === 2) {
              await publish(unknown);
            } else if (drafts === 3) {
              // Each inspect reconciles real files before this handler releases Pi's draft.
              for (const output of outputs) {
                await publish(output);
              }
            }
          });
          pi.on("agent_settled", () => {
            idle = true;
          });
        },
      });
      const { session, faux, sessionManager } = attached;
      const grow = () => fauxAssistantMessage(fauxToolCall("grow", {}), { stopReason: "toolUse" });
      const capture = ({ messages }: TranscriptContext) => {
        const content = JSON.stringify(messages.filter((message) => message.role === "user"));
        requests.push(
          [...outputs, pending, unknown].flatMap((output, i) =>
            content.includes(output) ? [i] : [],
          ),
        );
        settled.push(idle);
        return fauxAssistantMessage("Received.");
      };
      faux.setResponses([
        grow(),
        grow(),
        (ctx) => {
          capture(ctx);
          return grow();
        },
        (ctx) => {
          capture(ctx);
          return fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
            stopReason: "toolUse",
          });
        },
        (ctx) => {
          capture(ctx);
          return fauxAssistantMessage(
            fauxToolCall("agent_runs", { action: "inspect", id: "report-1", length: 8 }),
            { stopReason: "toolUse" },
          );
        },
        capture,
        capture,
        capture,
      ]);
      await session.prompt("Continue.");
      await session.waitForIdle();
      assert.equal(drafts, 3);
      assert.deepEqual(requests[0], [4], "unpriced reset cannot spend outgoing usage");
      assert.deepEqual(
        requests[1],
        [0, 1, 3],
        "already priced pending input must not be charged twice",
      );
      assert.deepEqual(requests[3], [0, 1, 2, 3], "prior consumption frees an ordinary wave");
      assert.equal(settled[3], false);
      const entries = branchCompletionEntries(sessionManager);
      assert.deepEqual(
        entries.map((entry) => record(entry.details)["id"]),
        ["report-1", "report-2", "report-3", "report-4", "report-5"],
      );
      assert.ok(
        entries.every((entry) => record(record(entry.details)["page"])["truncated"] === false),
      );
    });
  }
});
