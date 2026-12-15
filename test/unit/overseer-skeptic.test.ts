import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { PriorFinding } from "../../src/agent/contracts.ts";
import {
  evaluateLiveSkeptic,
  isPermanentReviewerFailure,
} from "../../src/agent/overseer-skeptic.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

nodeTest("only reviewer access and model-selection failures are permanent", () => {
  for (const reason of [
    "invalid_grant",
    "Refresh token expired",
    "revoked refresh token",
    "Unauthorized",
    "forbidden",
    "invalid_api_key",
    "Invalid API key",
    "authentication failed",
    "HTTP 401",
    "status 403",
    "403",
    "Permission denied",
    "not an available model",
    "Model 'review' not found",
    "model gpt-x does not exist",
    "unsupported model",
    "deprecated model",
    "Model gpt-x is not supported",
  ]) {
    assert.equal(isPermanentReviewerFailure(reason), true, reason);
  }
  for (const reason of [
    "stream ended before message_stop",
    "missing terminal event",
    "schema mismatch",
    "invalid JSON",
    "HTTP 429",
    "503 unavailable",
    "timeout",
    "socket reset",
    "OAuth refresh failed: socket hang up",
    "OAuth token refresh timed out",
    "id=14013",
    "path /tmp/x does not exist",
    "warning: feature deprecated",
    "request id 4013",
    "port 401",
  ]) {
    assert.equal(isPermanentReviewerFailure(reason), false, reason);
  }
  for (const code of [
    401,
    403,
    "invalid_grant",
    "authentication_error",
    "invalid_api_key",
    "model_not_found",
    "PERMISSION_DENIED",
    "UNAUTHENTICATED",
    429,
    "ECONNRESET",
  ]) {
    const diagnostics = [{ type: "error", timestamp: 0, error: { message: "err", code } }];
    assert.equal(
      isPermanentReviewerFailure("err", diagnostics),
      code !== 429 && code !== "ECONNRESET",
      String(code),
    );
  }
});

nodeTest(
  "grounded repeats use file and normalized excerpt, not kind; only unchanged approvals suppress blockers",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skeptic-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const model = native.faux.getModel();
    const judge = `${model.provider}/${model.id}`;
    const approved: PriorFinding = {
      checkpoint: 1,
      status: "approved",
      tree: "first",
      kind: "intent_drift",
      file: "timer.ts",
      excerpt: "const   interval =\n60_000",
      why: "Keep this interval.",
    };
    const finding = {
      file: "timer.ts",
      kind: "dropped_behavior",
      excerpt: "export const interval = 60_000;",
      why: "Changes the interval.",
      blocking: true,
    };
    const review = async (tree: string, priorFindings: PriorFinding[]) => {
      native.faux.setResponses([
        fauxAssistantMessage(
          JSON.stringify({
            action: "flag",
            findings: [finding, { ...finding, blocking: false }],
          }),
        ),
      ]);
      const outcome = await evaluateLiveSkeptic(
        base,
        { overseer: { enabled: true, judge } },
        {
          modelRegistry: native.context.modelRegistry,
          judgeSpec: judge,
          ownerContext: undefined,
          taskPrompt: "Review the timer",
          guidance: [],
          changedFiles: ["timer.ts"],
          diff: "diff --git a/timer.ts b/timer.ts\n--- a/timer.ts\n+++ b/timer.ts\n@@ -0,0 +1 @@\n+export const interval = 60_000;\n",
          review: {
            description: "timer",
            history: [],
            priorFindings,
            tree,
            final: true,
            focus: undefined,
            sharedScope: undefined,
          },
          failed: new Set(),
          signal: undefined,
        },
      );
      assert.equal(outcome.kind, "verdict");
      assert.equal(outcome.verdict.droppedUngrounded, 0);
      return [outcome.verdict.blocking.length, outcome.verdict.notes.length];
    };
    assert.deepEqual(await review("first", [approved]), [0, 0]);
    assert.deepEqual(await review("later", [approved]), [1, 0]);
    assert.deepEqual(await review("first", [approved, { ...approved, status: "steered" }]), [1, 0]);
    assert.deepEqual(await review("first", [{ ...approved, status: "noted" }]), [1, 0]);
    assert.deepEqual(await review("first", [{ ...approved, status: "observed" }]), [1, 1]);
    assert.deepEqual(await review("first", [{ ...approved, file: "other.ts" }]), [1, 1]);
    assert.deepEqual(await review("first", [{ ...approved, excerpt: "60_000" }]), [1, 1]);
  },
);

nodeTest("thrown permanent provider errors blacklist immediately without retrying", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skeptic-throw-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(native.dispose);
  const model = native.faux.getModel();
  const judge = `${model.provider}/${model.id}`;
  let calls = 0;
  const failed = new Set<string>();
  const outcome = await evaluateLiveSkeptic(
    base,
    { overseer: { enabled: true, judge } },
    {
      modelRegistry: {
        getAvailable: () => [model],
        find: () => model,
        streamSimple: () => ({
          result: () => {
            calls += 1;
            return Promise.reject(new Error("OAuth refresh failed: invalid_grant"));
          },
        }),
      },
      judgeSpec: judge,
      ownerContext: undefined,
      taskPrompt: "Review the timer",
      guidance: [],
      changedFiles: ["timer.ts"],
      diff: "diff --git a/timer.ts b/timer.ts\n--- a/timer.ts\n+++ b/timer.ts\n@@ -0,0 +1 @@\n+export const interval = 60_000;\n",
      failed,
      signal: undefined,
    },
  );
  assert.equal(outcome.kind, "unavailable");
  assert.equal(calls, 1);
  assert.equal(failed.has(judge), true);
});
