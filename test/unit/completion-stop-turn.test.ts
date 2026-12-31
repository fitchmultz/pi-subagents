import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { enqueue } from "../../src/agent/storage.ts";
import { startCompletionRunner } from "../support/completion-runner.ts";

nodeTest(
  "stopping a streaming delegated turn preserves committed partial output and usage",
  async (t) => {
    const full = "streamed-partial-output-".repeat(300);
    const runner = startCompletionRunner(t, {
      prefix: "stop-streaming",
      provider: "stop-streaming-test",
      prompt: "Streaming delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const streaming = path.join(controlDir, "streaming");
        const requests = path.join(controlDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const full = ${JSON.stringify(full)};
const streaming = ${JSON.stringify(streaming)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "stop-streaming-test",
    models: [{ id: "m1", reasoning: false }],
    tokensPerSecond: 50,
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    fs.appendFileSync(requests, calls + "\\n");
    return fauxAssistantMessage(calls === 1 ? full : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let marked = false;
  pi.on("message_update", (event) => {
    if (marked || event.assistantMessageEvent?.type !== "text_delta") return;
    marked = true;
    fs.writeFileSync(streaming, "");
  });
}
`;
      },
    });

    await runner.waitForFile(runner.controlPath("streaming"), "first streamed delta");
    enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
    const result = await runner.waitForResult(runner.firstId, 10_000);
    assert.equal(result.status, "stopped", `stop result failed: ${runner.stderr()}`);
    const output = runner.outputOf(runner.firstId);
    assert.ok(
      output.length > 0,
      `stopped streaming turn must preserve partial output: ${runner.stderr()}`,
    );
    assert.ok(full.startsWith(output), "partial output must be a prefix of the committed response");
    assert.ok(output.length < full.length, "stopped streaming turn must not finish the response");
    assert.equal(result.accountingError, undefined);
    assert.equal(result.accountingPending, undefined);
    assert.ok(
      result.terminalEntryId !== undefined && result.terminalEntryId.length > 0,
      "the aborted assistant message must be the committed terminal entry",
    );
    assert.equal(
      result.contributions?.length,
      1,
      "the aborted assistant turn must carry its usage",
    );
    const usage = result.contributions[0]?.usage;
    assert.ok(usage !== undefined);
    assert.ok(usage.output > 0, "aborted assistant usage must include output tokens");
    assert.ok(usage.totalTokens > 0, "aborted assistant usage must include totals");
    assert.equal(
      fs.readFileSync(runner.controlPath("requests.log"), "utf8"),
      "1\n",
      "the stopped streaming turn must not issue another model request",
    );
  },
);

nodeTest("stopping during retry backoff preserves the committed provider error", async (t) => {
  const providerError = "429 too many requests: quota reached";
  const runner = startCompletionRunner(t, {
    prefix: "stop-retry",
    provider: "stop-retry-test",
    prompt: "Retrying delegated run",
    settings: {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
    },
    extension: ({ piAiUrl, controlDir }) => {
      const errorSeen = path.join(controlDir, "error-seen");
      const extraCall = path.join(controlDir, "extra-model-call");
      return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const errorSeen = ${JSON.stringify(errorSeen)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-retry-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 3 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: ${JSON.stringify(providerError)} })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  pi.on("agent_end", (event) => {
    if (fs.existsSync(errorSeen)) return;
    for (const message of event.messages) {
      if (message.role === "assistant" && message.stopReason === "error") {
        fs.writeFileSync(errorSeen, message.errorMessage ?? "");
      }
    }
  });
}
`;
    },
  });

  await runner.waitForFile(runner.controlPath("error-seen"), "provider error");
  enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
  const result = await runner.waitForResult(runner.firstId, 10_000);
  assert.equal(result.status, "stopped", `stop result failed: ${runner.stderr()}`);
  assert.equal(
    result.error,
    providerError,
    `stop must preserve the committed provider error: ${runner.stderr()}`,
  );
  assert.equal(
    fs.existsSync(runner.controlPath("extra-model-call")),
    false,
    `stop during backoff must not issue a retry: ${runner.stderr()}`,
  );
  await runner.waitForExit();
  assert.equal(
    runner.child.exitCode,
    0,
    `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
  );
});
