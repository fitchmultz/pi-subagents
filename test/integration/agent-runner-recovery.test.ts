import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readRunActivity, stalledMarker } from "../../src/agent/activity.ts";
import { actor } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { readAdmission, runDirectory, write } from "../../src/agent/storage.ts";
import {
  appendCallId,
  recoveryModel,
  recoveryProvider,
  recoveryReply,
  startRecoveryProvider,
  unauthorizedMessage,
} from "../fixtures/agent-runner-recovery-provider.ts";
import {
  assertRunnerProviderPrompts,
  runnerPromptText,
  startRunnerChild,
  waitForResult,
  type RunnerChild,
} from "../support/agent-runner.ts";
import { record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { ObservationViewer } from "../support/observation-viewer.ts";

const brief = "Append one saved change and report when the assignment is complete.";
// The outage drops the initial post-tool request and Pi's one native retry.
const disconnects = 2;
const transitAttempts = ["tool", "disconnect", "disconnect"];
// The second backoff is 8 seconds, beyond the normal 5-second readiness deadline.
const extendedBaseDelayMs = 4_000;

function admission(directory: string, id: string) {
  return readAdmission(path.join(directory, "admissions", `${id}.json`));
}

async function guideDuringRecovery(
  { base, launch, ownerCtx }: RunnerChild,
  provider: Awaited<ReturnType<typeof startRecoveryProvider>>,
  guidance: string,
  timeoutDisconnects?: "last" | "all",
): Promise<string> {
  const extendedRecovery = timeoutDisconnects !== undefined;
  const directory = runDirectory(base, launch.id);
  await waitFor(
    () => provider.requests.at(transitAttempts.length - 1)?.reply === "disconnect",
    "provider to hold the request from Pi's last native retry",
    extendedRecovery ? extendedBaseDelayMs + 5_000 : 5_000,
  );
  if (extendedRecovery) {
    const activity = () => readRunActivity(base, launch, "running");
    const nativeRetry = activity();
    assert.ok(nativeRetry?.phase === "retrying");
    const marker = path.join(directory, stalledMarker);
    assert.equal(fs.existsSync(marker), timeoutDisconnects === "all");
    await using originalMarker =
      timeoutDisconnects === "all" ? await fs.promises.open(marker, "r") : undefined;
    provider.releaseOutage();
    await waitFor(() => {
      const current = activity();
      return (
        current?.phase === "retrying" &&
        current.since > nativeRetry.since &&
        SessionManager.open(launch.sessionFile)
          .getEntries()
          .filter(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "assistant" &&
              entry.message.stopReason === "error",
          ).length === disconnects
      );
    }, "extended recovery after Pi logs the final transport timeout");
    assert.equal(provider.requests.length, transitAttempts.length);
    assert.equal(fs.existsSync(marker), true, "a timeout during extended backoff is still stalled");
    if (originalMarker !== undefined) {
      assert.equal(
        fs.statSync(marker, { bigint: true }).ino,
        (await originalMarker.stat({ bigint: true })).ino,
        "extended backoff never clears and recreates the native stall",
      );
    }
    if (timeoutDisconnects === "last") {
      const identity = actor(base, launch);
      assert.ok(identity);
      const viewer = await ObservationViewer.connect({
        token: identity.token,
        rootId: launch.rootId,
        sessionId: launch.sessionId,
        journal: launch.sessionFile,
        level: "activity",
      });
      try {
        await viewer.until(() => viewer.snapshot !== undefined, "live activity snapshot");
        assert.equal(record(viewer.activity)["phase"], "retrying", "/agents extended backoff");
      } finally {
        viewer.close();
      }
    }
  }
  const receipt = record(
    (await executeOwnerRuns(ownerCtx, { action: "continue", id: launch.id, prompt: guidance }))
      .details,
  );
  assert.equal(receipt["receipt"], "guidance");
  assert.equal(receipt["id"], launch.id);
  const id = text(receipt["command"]);
  if (extendedRecovery) {
    await waitFor(
      () => provider.requests[transitAttempts.length]?.reply === "complete",
      "the guidance to trigger a model request before the extended backoff expires",
    );
  }
  await waitFor(
    () => admission(directory, id) !== undefined,
    "admission of the concurrent guidance",
  );
  assert.equal(admission(directory, id)?.state, "accepted");
  if (!extendedRecovery) {
    provider.releaseOutage();
  }
  return id;
}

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
    name: "guidance interrupts extended recovery backoff without restarting the assignment",
    retry: true,
    outage: disconnects,
    attempts: transitAttempts,
    guidance: "Mention that the saved change passed verification.",
    timeoutDisconnects: "last",
    status: "completed",
  },
  {
    name: "an existing transport stall remains published through extended backoff",
    retry: true,
    outage: disconnects,
    attempts: transitAttempts,
    guidance: "Mention that the saved change passed verification.",
    timeoutDisconnects: "all",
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
    const timeoutDisconnects =
      "timeoutDisconnects" in scenario ? scenario.timeoutDisconnects : undefined;
    const provider = await startRecoveryProvider(t, scenario.outage, {
      holdLastDisconnect: guidance !== undefined,
      timeoutDisconnects,
    });
    const child = await startRunnerChild(t, {
      prompt: brief,
      provider: recoveryProvider,
      model: recoveryModel,
      settings: {
        retry: {
          enabled: scenario.retry,
          maxRetries: 1,
          baseDelayMs: timeoutDisconnects === undefined ? 1 : extendedBaseDelayMs,
          ...(timeoutDisconnects === undefined ? {} : { provider: { timeoutMs: 1000 } }),
        },
      },
      prepare: ({ agentDir }) => write(path.join(agentDir, "models.json"), provider.models),
    });
    const { base, cwd, launch } = child;
    const directory = runDirectory(base, launch.id);
    const admissions = path.join(directory, "admissions");
    const guidanceCommand =
      guidance === undefined
        ? undefined
        : await guideDuringRecovery(child, provider, guidance, timeoutDisconnects);
    const result = await waitForResult(base, launch.id);
    assert.equal(result.id, launch.id);
    assert.equal(fs.existsSync(path.join(directory, stalledMarker)), false);
    assert.deepEqual(provider.errors, []);
    const replies = provider.requests.map((request) => request.reply);
    assert.deepEqual(replies.slice(0, scenario.attempts.length), scenario.attempts);
    assert.equal(fs.readFileSync(path.join(cwd, "changes.txt"), "utf8"), "saved change\n");
    assert.equal(admission(directory, launch.id)?.action, "run");
    assert.equal(admission(directory, launch.id)?.state, "accepted");
    assert.deepEqual(
      fs.readdirSync(admissions).sort(),
      [launch.id, ...(guidanceCommand === undefined ? [] : [guidanceCommand])]
        .map((id) => `${id}.json`)
        .sort(),
    );
    if (guidanceCommand !== undefined) {
      assert.equal(admission(directory, guidanceCommand)?.action, "steer");
      assert.equal(admission(directory, guidanceCommand)?.runId, launch.id);
    }

    const journal = SessionManager.open(launch.sessionFile);
    assert.equal(journal.getSessionId(), launch.sessionId);
    const messages = journal
      .getEntries()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    const prompts = messages.filter((message) => message.role === "user");
    assert.deepEqual(
      prompts.map(runnerPromptText),
      guidance === undefined ? [brief] : [brief, guidance],
      "journal keeps the original prompt text",
    );
    const toolResults = messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(
      toolResults.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError })),
      [{ toolCallId: appendCallId, toolName: "bash", isError: false }],
    );
    for (const [index, request] of provider.requests.entries()) {
      assert.equal(request.sessionId, launch.sessionId);
      await assertRunnerProviderPrompts(
        launch,
        request.messages,
        request.reply === "complete" && guidance !== undefined ? [brief, guidance] : [brief],
        `provider request ${index + 1} (${request.reply}) preserves the prompt and sender`,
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
