import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { admissionSchema } from "../../src/agent/contracts.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { read, runDirectory, write } from "../../src/agent/storage.ts";
import {
  appendCallId,
  recoveryModel,
  recoveryProvider,
  recoveryReply,
  startRecoveryProvider,
  unauthorizedMessage,
} from "../fixtures/agent-runner-recovery-provider.ts";
import { startRunnerChild, waitForResult } from "../support/agent-runner.ts";
import { record, text, textAt } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

const brief = "Append one saved change and report when the assignment is complete.";
// The outage drops the initial post-tool request and Pi's one native retry.
const disconnects = 2;
const transitAttempts = ["tool", "disconnect", "disconnect"];

for (const scenario of [
  {
    name: "a child finishes its original assignment after the provider outlasts Pi's retries",
    retry: true,
    outage: disconnects,
    attempts: transitAttempts,
    status: "completed",
  },
  {
    name: "guidance queued during the last native retry arrives once in the original assignment",
    retry: true,
    outage: disconnects,
    attempts: transitAttempts,
    guidance: "Mention that the saved change passed verification.",
    status: "completed",
  },
  {
    name: "a child preserves opt-out of retries after a provider disconnect",
    retry: false,
    outage: disconnects,
    attempts: ["tool", "disconnect"],
    status: "failed",
    error: /connection error/i,
  },
  {
    name: "a child fails without retrying after a terminal provider authentication error",
    retry: true,
    outage: "unauthorized",
    attempts: ["tool", "unauthorized"],
    status: "failed",
    error: new RegExp(`\\b401\\b.*${unauthorizedMessage}`),
  },
] as const) {
  await test(scenario.name, async (t) => {
    const guidance = "guidance" in scenario ? scenario.guidance : undefined;
    const provider = await startRecoveryProvider(t, scenario.outage, {
      holdLastDisconnect: guidance !== undefined,
    });
    const { base, cwd, launch, ownerCtx } = await startRunnerChild(t, {
      prompt: brief,
      provider: recoveryProvider,
      model: recoveryModel,
      settings: { retry: { enabled: scenario.retry, maxRetries: 1, baseDelayMs: 1 } },
      prepare: ({ agentDir }) => write(path.join(agentDir, "models.json"), provider.models),
    });
    const directory = runDirectory(base, launch.id);
    const admissions = path.join(directory, "admissions");
    const admission = (id: string) => read(path.join(admissions, `${id}.json`), admissionSchema);
    let guidanceCommand: string | undefined;
    if (guidance !== undefined) {
      await waitFor(
        () => provider.requests.at(transitAttempts.length - 1)?.reply === "disconnect",
        "provider to hold the request from Pi's last native retry",
      );
      const receipt = record(
        (await executeOwnerRuns(ownerCtx, { action: "continue", id: launch.id, prompt: guidance }))
          .details,
      );
      assert.equal(receipt["receipt"], "guidance");
      assert.equal(receipt["id"], launch.id);
      const id = text(receipt["command"]);
      guidanceCommand = id;
      await waitFor(() => admission(id) !== undefined, "admission of the concurrent guidance");
      assert.equal(admission(id)?.state, "accepted");
      provider.releaseOutage();
    }
    const result = await waitForResult(base, launch.id);
    assert.equal(result.id, launch.id);
    assert.deepEqual(provider.errors, []);
    const replies = provider.requests.map((request) => request.reply);
    assert.deepEqual(replies.slice(0, scenario.attempts.length), scenario.attempts);
    assert.equal(fs.readFileSync(path.join(cwd, "changes.txt"), "utf8"), "saved change\n");
    assert.equal(admission(launch.id)?.action, "run");
    assert.equal(admission(launch.id)?.state, "accepted");
    assert.deepEqual(
      fs.readdirSync(admissions).sort(),
      [launch.id, ...(guidanceCommand === undefined ? [] : [guidanceCommand])]
        .map((id) => `${id}.json`)
        .sort(),
    );
    if (guidanceCommand !== undefined) {
      assert.equal(admission(guidanceCommand)?.action, "steer");
      assert.equal(admission(guidanceCommand)?.runId, launch.id);
    }

    const journal = SessionManager.open(launch.sessionFile);
    assert.equal(journal.getSessionId(), launch.sessionId);
    const messages = journal
      .getEntries()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    const prompts = messages.filter((message) => message.role === "user");
    assert.deepEqual(
      prompts.map(({ content }) => (typeof content === "string" ? content : textAt(content))),
      guidance === undefined ? [brief] : [brief, guidance],
    );
    const toolResults = messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(
      toolResults.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError })),
      [{ toolCallId: appendCallId, toolName: "bash", isError: false }],
    );
    for (const [index, request] of provider.requests.entries()) {
      assert.equal(request.sessionId, launch.sessionId);
      assert.deepEqual(
        request.messages
          .filter((message) => message["role"] === "user")
          .map(({ content }) => (typeof content === "string" ? content : textAt(content))),
        request.reply === "complete" && guidance !== undefined ? [brief, guidance] : [brief],
      );
      const tools = request.messages.filter((message) => message["role"] === "tool");
      assert.deepEqual(
        tools.map((message) => [message["tool_call_id"], message["content"]]),
        index === 0 ? [] : [[appendCallId, "change saved\n"]],
      );
    }

    assert.equal(
      result.status,
      scenario.status,
      `Provider replies: ${replies.join(", ")}. Terminal error: ${result.error ?? "(none)"}`,
    );
    if (scenario.status === "completed") {
      assert.deepEqual(replies, [...scenario.attempts, "complete"]);
      assert.equal(result.error, undefined);
      assert.equal(fs.readFileSync(path.join(directory, "output.txt"), "utf8"), recoveryReply);
    } else {
      assert.deepEqual(replies, scenario.attempts);
      assert.match(result.error ?? "", scenario.error);
    }
  });
}
