import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readRunActivity } from "../../src/agent/activity.ts";
import { admissionSchema } from "../../src/agent/contracts.ts";
import { actor, alive } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { read, runDirectories, runDirectory, write } from "../../src/agent/storage.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import {
  appendCallId,
  recoveryModel,
  recoveryProvider,
  recoveryReply,
  startRecoveryProvider,
} from "../fixtures/agent-runner-recovery-provider.ts";
import { resultPath, startRunnerChild, waitForResult } from "../support/agent-runner.ts";
import { record, text, textAt } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

const authHelper = fileURLToPath(new URL("../fixtures/preflight-auth-command.ts", import.meta.url));
const key = "local-command-fixture";
const assignment = "Append one saved change and report when the assignment is complete.";
const guidance = "Mention that the saved change passed verification.";

delete process.env["CLOUDFLARE_ACCOUNT_ID"];

for (const scenario of [
  "recover",
  "stop",
  "retries disabled",
  "negative retry limit",
  "no stored credential",
  "successful command but missing provider configuration",
] as const) {
  await test(`native child startup after an auth outage: ${scenario}`, async (t) => {
    const provider = await startRecoveryProvider(t, 0, { storedApiKey: key });
    const missingAccount = scenario === "successful command but missing provider configuration";
    const providerId = missingAccount ? "cloudflare-workers-ai" : recoveryProvider;
    const { base, cwd, agentDir, launch, ownerCtx } = await startRunnerChild(t, {
      prompt: assignment,
      provider: providerId,
      model: missingAccount ? "@cf/meta/llama-3.3-70b-instruct-fp8-fast" : recoveryModel,
      settings: {
        retry: {
          enabled: scenario !== "retries disabled",
          ...(scenario === "negative retry limit" ? { maxRetries: -1 } : {}),
          baseDelayMs: 10,
        },
      },
      prepare: ({ agentDir: dir }) => {
        if (missingAccount) {
          fs.writeFileSync(path.join(dir, "auth-ready"), "");
        } else {
          write(path.join(dir, "models.json"), provider.models);
        }
        const attempts = path.join(dir, "auth-attempts");
        fs.writeFileSync(attempts, "");
        if (scenario !== "no stored credential") {
          const args = [process.execPath, authHelper, path.join(dir, "auth-ready"), attempts, key];
          const command = args
            .map(process.platform === "win32" ? (arg) => `"${arg}"` : shellQuote)
            .join(" ");
          write(path.join(dir, "auth.json"), {
            [providerId]: { type: "api_key", key: `!${command}` },
          });
        }
      },
    });
    const gate = path.join(agentDir, "auth-ready");
    const attempts = () =>
      fs.readFileSync(path.join(agentDir, "auth-attempts"), "utf8").split("\n").filter(Boolean);
    const recovering = () => readRunActivity(base, launch, "running")?.phase === "retrying";
    let steer: string | undefined;
    if (missingAccount || scenario === "negative retry limit") {
      await waitFor(
        () => attempts().length > 1 || fs.existsSync(resultPath(base, launch.id)),
        "terminal auth failure without executing the credential command again",
      );
      assert.deepEqual(attempts(), [missingAccount ? "succeeded" : "failed"]);
    }
    if (scenario === "recover" || scenario === "stop") {
      await waitFor(
        () =>
          (recovering() && attempts().length >= 2) || fs.existsSync(resultPath(base, launch.id)),
        "the child to keep retrying after two failed credential lookups",
      );
      if (!recovering()) {
        assert.fail((await waitForResult(base, launch.id)).error);
      }
      assert.ok(attempts().every((attempt) => attempt === "failed"));
      assert.deepEqual(provider.requests, []);
      if (scenario === "recover") {
        const receipt = record(
          (
            await executeOwnerRuns(ownerCtx, {
              action: "continue",
              id: launch.id,
              prompt: guidance,
            })
          ).details,
        );
        assert.equal(receipt["receipt"], "guidance");
        assert.equal(receipt["id"], launch.id);
        steer = text(receipt["command"]);
        fs.writeFileSync(gate, "");
      } else {
        const resident = actor(base, launch);
        assert.ok(resident);
        await executeOwnerRuns(ownerCtx, { action: "stop", id: launch.id });
        const stopped = await waitForResult(base, launch.id);
        assert.equal(stopped.status, "stopped", stopped.error);
        fs.writeFileSync(gate, "");
        await waitFor(() => !alive(resident), "the stopped actor to exit");
      }
    }

    const result = await waitForResult(base, launch.id);
    const directory = runDirectory(base, launch.id);
    assert.equal(result.id, launch.id);
    assert.deepEqual(runDirectories(base), [launch.id]);
    assert.deepEqual(
      fs.readdirSync(directory).filter((name) => name.endsWith(".jsonl")),
      [path.basename(launch.sessionFile)],
    );
    assert.deepEqual(provider.errors, []);
    const journal = SessionManager.open(launch.sessionFile);
    assert.equal(journal.getSessionId(), launch.sessionId);
    const messages = journal
      .getEntries()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    const userMessages = messages.filter((message) => message.role === "user");
    const toolResults = messages.filter((message) => message.role === "toolResult");
    if (scenario !== "recover") {
      assert.deepEqual(provider.requests, []);
      assert.deepEqual(userMessages, []);
      assert.deepEqual(toolResults, []);
      assert.equal(fs.existsSync(path.join(cwd, "changes.txt")), false);
      if (scenario !== "stop") {
        assert.equal(result.status, "failed");
        assert.match(result.error ?? "", new RegExp(`No API key found for ${providerId}\\.`));
        assert.deepEqual(
          attempts(),
          scenario === "no stored credential" ? [] : [missingAccount ? "succeeded" : "failed"],
        );
      }
      return;
    }

    assert.equal(result.status, "completed", result.error);
    assert.equal(attempts().at(-1), "succeeded");
    assert.equal(fs.readFileSync(path.join(directory, "output.txt"), "utf8"), recoveryReply);
    assert.equal(fs.readFileSync(path.join(cwd, "changes.txt"), "utf8"), "saved change\n");
    assert.deepEqual(
      userMessages.map(({ content }) => (typeof content === "string" ? content : textAt(content))),
      [assignment, guidance],
    );
    assert.deepEqual(
      toolResults.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError })),
      [{ toolCallId: appendCallId, toolName: "bash", isError: false }],
    );
    assert.ok(steer !== undefined);
    const admissions = path.join(directory, "admissions");
    assert.deepEqual(
      fs.readdirSync(admissions).sort(),
      [`${launch.id}.json`, `${steer}.json`].sort(),
    );
    for (const [id, action] of [
      [launch.id, "run"],
      [steer, "steer"],
    ] as const) {
      const admission = read(path.join(admissions, `${id}.json`), admissionSchema);
      assert.ok(admission);
      assert.equal(admission.state, "accepted");
      assert.equal(admission.action, action);
      assert.equal(admission.runId, launch.id);
    }
    assert.deepEqual(
      provider.requests.map((request) => request.reply),
      ["tool", "complete"],
    );
    for (const { sessionId, messages: wireMessages, reply } of provider.requests) {
      assert.equal(sessionId, launch.sessionId);
      const prompts = wireMessages
        .filter((message) => message["role"] === "user")
        .map(({ content }) => (typeof content === "string" ? content : textAt(content)));
      assert.deepEqual(prompts, [assignment, guidance]);
      const tools = wireMessages.filter((message) => message["role"] === "tool");
      assert.deepEqual(
        tools.map((message) => [message["tool_call_id"], message["content"]]),
        reply === "tool" ? [] : [[appendCallId, "change saved\n"]],
      );
    }
  });
}
