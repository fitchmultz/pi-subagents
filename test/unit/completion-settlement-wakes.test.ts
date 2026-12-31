import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { enqueue, successor } from "../../src/agent/storage.ts";
import { startCompletionRunner } from "../support/completion-runner.ts";

nodeTest(
  "agent_end follow-up starting a second native turn does not stall the next continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "agent-end-followup",
      provider: "agent-end-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, workDir }) => {
        const requests = path.join(workDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({ provider: "agent-end-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  const outputs = ["FIRST_OK", "FOLLOWUP_OK", "SECOND_OK"];
  provider.setResponses(Array.from({ length: 6 }, () => () => {
    const call = ++calls;
    const output = outputs[call - 1] ?? "UNEXPECTED";
    fs.appendFileSync(requests, call + ":" + output + "\\n");
    return fauxAssistantMessage(output);
  }));
  pi.registerProvider(provider.provider);
  let followUpQueued = false;
  pi.on("agent_end", () => {
    if (followUpQueued) return;
    followUpQueued = true;
    pi.sendMessage({ customType: "agent-end-followup", content: "After agent end", display: false }, { triggerTurn: true });
  });
}
`;
      },
    });

    const firstResult = await runner.waitForResult(runner.firstId);
    assert.equal(firstResult.status, "completed", `first run failed: ${runner.stderr()}`);

    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    enqueue(runner.base, second, { action: "run" });
    const secondResult = await runner.waitForResult(second.id);
    assert.equal(secondResult.status, "completed", `second run failed: ${runner.stderr()}`);
    assert.equal(runner.outputOf(second.id), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(path.join(runner.workDir, "requests.log"), "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:FOLLOWUP_OK", "3:SECOND_OK"],
      "the agent_end follow-up completes inside the same settlement before the continuation runs",
    );
  },
);

nodeTest(
  "silent sibling wakes preserve the native child report and terminal accounting across maintenance",
  async (t) => {
    const report = "The assignment is complete. Here are the verified findings.";
    const runner = startCompletionRunner(t, {
      prefix: "sibling-wake",
      provider: "sibling-wake-test",
      prompt: "Produce the report",
      settings: {
        compaction: { enabled: true, reserveTokens: 118_000, keepRecentTokens: 0 },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      },
      extension: ({
        piAiUrl,
        owner,
      }) => `import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "sibling-wake-test",
    models: [{ id: "m1" }],
  });
  const replies = [${JSON.stringify(report)}, null, " ", " \\n\\t"];
  let compacting = false;
  pi.on("session_before_compact", () => { compacting = true; });
  pi.on("session_compact", () => { compacting = false; });
  provider.setResponses(Array.from({ length: 8 }, () => () => {
    const text = compacting ? "Context checkpoint." : replies.shift();
    return text === null
      ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service unavailable" })
      : fauxAssistantMessage(text ?? "Unexpected turn");
  }));
  pi.registerProvider(provider.provider);
  let turns = 0;
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const cost = ++turns / 1000;
    return { message: { ...message, usage: {
      ...message.usage,
      cost: { ...message.usage.cost, input: cost, total: cost },
    } } };
  });
  let wake = 0;
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "custom") {
      event.systemPromptOptions.sections.fixture_roster = "Roster refreshed for sibling update " + wake;
      return { message: { customType: "intercom-siblings", content: "Sibling roster", display: false } };
    }
  });
  pi.on("agent_settled", () => {
    if (++wake > 2) return;
    const content = "Sibling update " + wake + " with ordinary status information.".repeat(1700);
    pi.sendMessage({
      customType: "intercom_message",
      content,
      display: true,
      details: {
        from: {
          id: "sibling", cwd: process.cwd(), model: "m1",
          parentSessionId: ${JSON.stringify(owner)}, rootSessionId: ${JSON.stringify(owner)},
        },
        message: { id: "update-" + wake, timestamp: Date.now() },
        textStart: 0,
        textEnd: content.length,
      },
    }, { triggerTurn: true });
  });
}
`,
    });

    const result = await runner.waitForResult(runner.firstId);
    const manager = SessionManager.open(runner.launch.sessionFile);
    const branch = manager.getBranch();
    const assistants = branch.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? [{ id: entry.id, message: entry.message }]
        : [],
    );
    assert.ok(
      branch.some(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "system" &&
          entry.message.sections?.["fixture_roster"] !== undefined,
      ),
      "the SDK journaled a system declaration during the sibling tail",
    );
    assert.deepEqual(
      assistants.map(({ message }) => [message.stopReason, message.content]),
      [
        ["stop", [{ type: "text", text: report }]],
        ["error", []],
        ["stop", [{ type: "text", text: " " }]],
        ["stop", [{ type: "text", text: " \n\t" }]],
      ],
      "both silent replies must be committed in the original run",
    );
    const failed = assistants.find(({ message }) => message.stopReason === "error");
    assert.ok(
      branch.some(
        (entry) =>
          entry.type === "context_edit" &&
          entry.targetId === failed?.id &&
          entry.replacement === null,
      ),
      "Pi omitted the failed sibling reply before retrying it",
    );
    assert.equal(result.terminalEntryId, assistants.at(-1)?.id);
    assert.deepEqual(
      result.contributions?.map((entry) => entry.usage),
      branch.flatMap((entry) => {
        if (entry.type === "compaction") {
          assert.ok(entry.usage, "compaction ran through the native summarizer");
          return [entry.usage];
        }
        return entry.type === "message" && entry.message.role === "assistant"
          ? [entry.message.usage]
          : [];
      }),
    );
    assert.deepEqual(
      assistants.map(({ message }) => message.usage.cost.total),
      [0.001, 0.002, 0.003, 0.004],
    );
    assert.deepEqual(result.telemetry, { turns: 4, compactions: 2, costUsd: 0.01 });
    assert.equal(runner.outputOf(runner.firstId), report, `run failed: ${runner.stderr()}`);
    assert.equal(result.status, "completed", `run failed: ${runner.stderr()}`);
  },
);
