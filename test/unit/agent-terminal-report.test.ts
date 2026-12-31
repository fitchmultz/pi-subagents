import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import { captureResult, type EndedRun } from "../../src/agent/runner-result.ts";
import { UsageIndex } from "../../src/agent/usage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { textSpan } from "../../src/shared/message-text.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const report = "Assignment complete.";
const silent = () => fauxAssistantMessage(" \n\u200b");
const noReply = { status: "failed", error: "No final reply." };

async function child(
  t: TestContext,
  { reply = fauxAssistantMessage(report), terminate = false, inherited = false } = {},
) {
  const cwd = homedir();
  const agentDir = getPiAgentDir();
  const manager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const { session, faux, dispose } = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
    configure(pi) {
      pi.registerTool({
        name: "work",
        label: "Work",
        description: "Save the findings.",
        parameters: obj({}),
        execute: async () => ({ content: [fauxText("Saved")], details: {}, terminate }),
      });
    },
  });
  t.after(dispose);
  session.setActiveToolsByName(["work"]);
  const model = faux.getModel();
  const launch = {
    ...usageLaunch(text(manager.getSessionFile())),
    cwd,
    agentDir,
    owner: randomUUID(),
    sessionId: manager.getSessionId(),
    provider: model.provider,
    model: model.id,
  };
  const accounting = new UsageIndex();
  const boundary = () => new Set(manager.getEntries().map(({ id }) => id));
  const start = boundary();
  faux.setResponses([reply]);
  await session.prompt("Perform the assignment.");
  const baseline = inherited ? boundary() : start;
  const inbound = (
    parentSessionId: string | null = launch.owner,
    id = nativePeerId(randomUUID()),
  ) => {
    const body = "An update from Intercom.";
    return {
      customType: "intercom_message",
      content: body,
      display: true,
      details: {
        from: {
          id,
          cwd,
          model: model.id,
          rootSessionId: parentSessionId ?? launch.owner,
          parentSessionId: parentSessionId ?? undefined,
        },
        message: { id: randomUUID(), timestamp: Date.now() },
        ...textSpan("", body),
      },
    };
  };
  const parentMessage = () => inbound(null, nativePeerId(launch.owner));
  const wake = async (
    replies = [silent()],
    message: Parameters<AgentSession["sendCustomMessage"]>[0] = inbound(),
  ) => {
    faux.setResponses(replies);
    await session.sendCustomMessage(message, { triggerTurn: true });
  };
  const settle = (override?: Pick<EndedRun, "stopping" | "error">) => {
    const { result, output, terminalFailure } = captureResult(launch, {
      session,
      baseline,
      accounting,
      stopping: false,
      ...override,
    });
    assert.notEqual(
      result.terminalEntryId,
      undefined,
      "the native assistant turn must be journaled",
    );
    return { status: result.status, error: result.error, output, terminalFailure };
  };
  return { session, faux, manager, launch, inbound, parentMessage, wake, settle };
}

const preamble = "I will save the findings.";
const toolReply = (stopReason: "toolUse" | "stop") =>
  fauxAssistantMessage([fauxText(preamble), fauxToolCall("work", {})], { stopReason });

function assertWorked(manager: SessionManager) {
  assert.ok(
    manager
      .getBranch()
      .some(
        (entry) =>
          entry.type === "message" && entry.message.role === "toolResult" && !entry.message.isError,
      ),
  );
}

for (const [label, reply, terminate] of [
  ["an empty reply", () => fauxAssistantMessage([]), false],
  ["invisible text", () => fauxAssistantMessage(" \n\t\u00a0\u200b\x1b[31m\x1b[0m"), false],
  ["a terminating tool turn", () => toolReply("toolUse"), true],
  ["a terminating tool turn with a provider stop", () => toolReply("stop"), true],
] as const) {
  nodeTest(`${label} does not complete the assignment`, async (t) => {
    const { manager, settle } = await child(t, { reply: reply(), terminate });
    const settled = settle();
    assert.partialDeepStrictEqual(settled, { ...noReply, terminalFailure: false });
    if (terminate) {
      assertWorked(manager);
      assert.equal(settled.output, preamble);
    }
  });
}

nodeTest(
  "a newer sibling reply supersedes the original report even after a silent wake",
  async (t) => {
    const run = await child(t);
    const revised = "I verified an additional finding.";
    await run.wake([fauxAssistantMessage(revised)]);
    await run.wake();
    assert.partialDeepStrictEqual(run.settle(), { status: "completed", output: revised });
  },
);

for (const [label, intervening] of [
  [
    "a new user request",
    async ({ session, faux }: Child) => {
      faux.setResponses([silent()]);
      await session.sendUserMessage("Please take on a revised assignment.");
    },
  ],
  [
    "a parent Intercom request",
    ({ wake, parentMessage }: Child) => wake([silent()], parentMessage()),
  ],
  ["an unrelated peer", ({ wake, inbound }: Child) => wake([silent()], inbound(randomUUID()))],
  [
    "a self send",
    ({ wake, inbound, launch }: Child) =>
      wake([silent()], inbound(launch.owner, nativePeerId(launch.sessionId))),
  ],
  [
    "unverified journal metadata",
    ({ wake, inbound }: Child) => wake([silent()], { ...inbound(), details: undefined }),
  ],
  [
    "new tool work",
    async ({ wake, manager }: Child) => {
      await wake([toolReply("toolUse"), silent()]);
      assertWorked(manager);
    },
  ],
  [
    "browsing away from the report",
    async ({ session, manager }: Child) => {
      const request = manager
        .getBranch()
        .findLast((entry) => entry.type === "message" && entry.message.role === "user");
      assert.ok(request);
      await session.navigateTree(request.id, { summarize: false });
    },
  ],
] as const) {
  nodeTest(`${label} prevents an older report from answering a silent sibling wake`, async (t) => {
    const run = await child(t);
    await intervening(run);
    await run.wake();
    assert.partialDeepStrictEqual(run.settle(), noReply);
  });
}

type Child = Awaited<ReturnType<typeof child>>;

nodeTest("a sibling wake cannot reuse the previous assignment's report", async (t) => {
  const run = await child(t, { inherited: true });
  await run.wake();
  assert.partialDeepStrictEqual(run.settle(), noReply);
});

nodeTest("an unanswered parent Intercom request after a silent wake blocks reuse", async (t) => {
  const run = await child(t);
  await run.wake();
  await run.session.sendCustomMessage(run.parentMessage(), { triggerTurn: false });
  assert.partialDeepStrictEqual(run.settle(), noReply);
});

for (const [reason, status, error] of [
  ["error", "failed", "Provider failure"],
  ["aborted", "stopped", undefined],
  ["length", "failed", "The model reached its output limit."],
] as const) {
  nodeTest(`a native ${reason} overrides the previous report`, async (t) => {
    const run = await child(t);
    const output = "Partial output";
    await run.wake([
      fauxAssistantMessage(output, {
        stopReason: reason,
        ...(reason === "error" ? { errorMessage: error } : {}),
      }),
    ]);
    assert.deepEqual(run.settle(), { status, error, output, terminalFailure: reason === "error" });
  });
}

for (const [label, override, outcome] of [
  ["a stop request", { stopping: true }, { status: "stopped", error: "No final reply." }],
  [
    "an execution error",
    { stopping: false, error: "Native run failed" },
    { status: "failed", error: "Native run failed" },
  ],
] as const) {
  nodeTest(`${label} overrides a report with a silent sibling tail`, async (t) => {
    const run = await child(t);
    await run.wake();
    const settled = run.settle(override);
    assert.partialDeepStrictEqual(settled, outcome);
    assert.notEqual(settled.output, report);
  });
}
