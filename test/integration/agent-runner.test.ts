import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { admissionSchema } from "../../src/agent/contracts.ts";
import { actor, alive, ensureActor } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import {
  enqueue,
  read,
  runDirectory,
  savedLaunch,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { resultPath, startRunnerChild, waitForCompleted } from "../support/agent-runner.ts";
import { readJson, record, text } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

const directoryOwner = fileURLToPath(
  new URL("../fixtures/native-execution-cwd-owner.ts", import.meta.url),
);
const provider = fileURLToPath(new URL("../fixtures/agent-runner-provider.ts", import.meta.url));
const modes = ["streaming", "settled", "user", "queued"] as const;

function startChild(
  t: TestContext,
  options: { readonly mode?: (typeof modes)[number]; readonly readOnly?: boolean } = {},
) {
  return startRunnerChild(t, {
    provider: "runner-fixture",
    model: "native-runner",
    prompt: options.mode === undefined ? "INITIAL_WRITE" : "Start child",
    ...(options.readOnly === true ? { readOnly: true } : {}),
    settings: { extensions: [provider, directoryOwner] },
    ...(options.mode === undefined
      ? {}
      : {
          prepare: ({ agentDir, target }) => {
            write(path.join(agentDir, "preflight.json"), { mode: options.mode, cwd: target });
          },
        }),
    waitForCompletion: true,
  });
}

async function completed(base: string, id: string): Promise<void> {
  await waitForCompleted(base, id);
}

for (const mode of modes) {
  nodeTest(
    `an explicit cwd reset separates native wake and delegated writes (${mode})`,
    { timeout: 30_000 },
    async (t) => {
      const { base, cwd, target, launch, agentDir } = await startChild(t, { mode });
      const next = successor(base, launch, "DELEGATED_WRITE", { cwd });
      assert.ok(next);
      enqueue(base, next, { action: "run" });
      await completed(base, next.id);

      assert.equal(fs.readFileSync(path.join(target, "wake.md"), "utf8"), "Wake edit.\n");
      assert.equal(fs.existsSync(path.join(cwd, "wake.md")), false);
      if (mode === "queued") {
        assert.equal(fs.readFileSync(path.join(target, "follow-up.md"), "utf8"), "Wake edit.\n");
      }
      assert.equal(
        fs.readFileSync(path.join(agentDir, "delegated-cwd"), "utf8"),
        `<cwd>\n${cwd}\n</cwd>`,
      );
      assert.equal(
        fs.readFileSync(path.join(cwd, "delegated.md"), "utf8"),
        "Delegated edit after wake.\n",
      );
      assert.equal(fs.existsSync(path.join(target, "delegated.md")), false);
    },
  );
}

nodeTest(
  "a mismatched-cwd command stops the resident without admission and runs on its replacement",
  { timeout: 30_000 },
  async (t) => {
    const { base, cwd, target, launch } = await startChild(t, { readOnly: true });
    const resident = actor(base, launch);
    assert.ok(resident !== undefined && alive(resident));
    // Bypass the owner's normal stop step so the resident must reject its own cwd mismatch.
    const next = successor(base, launch, "MOVED_WRITE", {
      cwd: target,
      readOnly: false,
      thinking: "medium",
    });
    assert.ok(next);
    const command = enqueue(base, next, { action: "run" });
    const admission = path.join(runDirectory(base, launch.rootId), "admissions", `${command}.json`);
    await waitFor(
      () => !alive(resident),
      "resident to stop after receiving the mismatched command",
      10_000,
    );
    const shutdown = record(
      readJson(path.join(resident.directory, `shutdown-${resident.token}.json`)),
    );
    assert.deepEqual(shutdown["errors"], []);
    assert.equal(fs.existsSync(admission), false);
    assert.equal(fs.existsSync(resultPath(base, next.id)), false);

    await ensureActor(base, next);
    await completed(base, next.id);
    assert.equal(read(admission, admissionSchema)?.state, "accepted");
    assert.equal(
      fs.readFileSync(path.join(target, "moved-worktree.txt"), "utf8"),
      "reasoning=medium\n",
    );
    assert.equal(fs.existsSync(path.join(cwd, "moved-worktree.txt")), false);
  },
);

nodeTest(
  "concurrent cwd continuations return the same live winner with distinct receipts",
  { timeout: 30_000 },
  async (t) => {
    const { base, cwd, target, agentDir, launch, ownerCtx } = await startChild(t, {
      readOnly: true,
    });
    const request = {
      action: "continue" as const,
      id: launch.id,
      prompt: "HOLD_MOVED_WRITE",
      cwd: target,
      readOnly: false,
    };
    const [first, second] = await Promise.all([
      executeOwnerRuns(ownerCtx, request),
      executeOwnerRuns(ownerCtx, request),
    ]);
    const a = record(first.details);
    const b = record(second.details);
    assert.deepEqual([text(a["receipt"]), text(b["receipt"])].sort(), [
      "continuation",
      "existing-successor",
    ]);
    const id = text(a["id"]);
    assert.equal(b["id"], id);
    await waitFor(
      () => fs.existsSync(path.join(agentDir, "moved-request")),
      "winner's held native request",
      10_000,
    );
    const winner = actor(base, savedLaunch(base, id, launch.owner));
    assert.ok(winner !== undefined && alive(winner));
    assert.equal(fs.existsSync(resultPath(base, id)), false);
    fs.writeFileSync(path.join(agentDir, "release-write"), "");
    await completed(base, id);
    assert.equal(fs.existsSync(path.join(target, "moved-worktree.txt")), true);
    assert.equal(fs.existsSync(path.join(cwd, "moved-worktree.txt")), false);
  },
);

nodeTest(
  "idle wakes honor the latest continuation's read-only setting in both directions",
  { timeout: 45_000 },
  async (t) => {
    for (const { initialReadOnly, nextReadOnly, verdict } of [
      { initialReadOnly: false, nextReadOnly: true, verdict: "BLOCKED" },
      { initialReadOnly: true, nextReadOnly: false, verdict: "WRITTEN" },
    ] as const) {
      const { base, cwd, agentDir, launch, ownerCtx } = await startChild(t, {
        readOnly: initialReadOnly,
      });
      const resident = actor(base, launch);
      assert.ok(resident !== undefined && alive(resident));
      assert.equal(fs.existsSync(path.join(cwd, "initial-write.txt")), !initialReadOnly);
      const resumed = await executeOwnerRuns(ownerCtx, {
        action: "continue",
        id: launch.id,
        prompt: "Prepare for an idle wake",
        readOnly: nextReadOnly,
      });
      await completed(base, text(record(resumed.details)["id"]));
      assert.equal(actor(base, launch)?.token, resident.token);

      fs.writeFileSync(path.join(agentDir, "trigger-idle-wake"), "");
      const result = path.join(agentDir, "idle-wake-result");
      await waitFor(() => fs.existsSync(result), "idle wake write verdict", 10_000);
      assert.equal(fs.readFileSync(result, "utf8"), verdict);
      assert.equal(fs.existsSync(path.join(cwd, "idle-wake.txt")), !nextReadOnly);
    }
  },
);
