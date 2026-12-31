import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deferCleanup } from "../support/cleanup.ts";
import { trySignalChildTree } from "../../src/shared/post-exit-stdio-guard.ts";
import { RunnerPreparation, RunnerStandby } from "../../src/agent/actor-spawn.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { runDirectory } from "../../src/agent/storage.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

async function forkFixture(t: TestContext, hostedDeadline: boolean) {
  const root = testDirectory(t, "fork-");
  const otherDir = path.join(root, "other");
  const base = path.join(root, "runs");
  fs.mkdirSync(otherDir, { mode: 0o700 });
  fs.mkdirSync(base, { mode: 0o700 });
  const manager = SessionManager.create(root, path.join(root, "parent"));
  const native = await createNativeSessionFixture({
    cwd: root,
    agentDir: root,
    sessionManager: manager,
  });
  deferCleanup(t, native.dispose);
  const builtin = native.context.modelRegistry.getAll().find((m) => m.provider === "openai");
  assert.ok(builtin);
  const priorMessage: Parameters<typeof manager.appendMessage>[0] = {
    role: "assistant",
    content: [{ type: "text", text: "prior" }],
    api: String(builtin.api),
    provider: builtin.provider,
    model: builtin.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  if (hostedDeadline) {
    Reflect.set(priorMessage, "providerThinkingLevel", "persistent");
  }
  manager.appendMessage(priorMessage);

  return {
    base,
    prepare: (signal: AbortSignal) =>
      prepareLaunch({
        signal,
        input: {
          prompt: "work",
          context: "fork",
          cwd: otherDir,
          model: `${builtin.provider}/${builtin.id}`,
        },
        context: native.context,
        base,
        owner: "owner-1",
        agentDir: root,
        thinking: "medium",
        executionCwd: root,
      }),
  };
}

nodeIt("a rejected cross-directory fork leaves its warm standby unclaimed", async (t) => {
  const { prepare } = await forkFixture(t, true);
  const runners = new RunnerStandby();
  const abort = new AbortController();
  deferCleanup(t, () => runners.close());
  runners.update(0, "fork-call", abort.signal);
  assert.equal(runners.active, true);
  const preparation = new RunnerPreparation(abort.signal, { runners, id: "fork-call" });
  deferCleanup(t, () => preparation[Symbol.dispose]());

  await assert.rejects(prepare(preparation.signal), /hosted reasoning deadline/);
  assert.equal(
    runners.active,
    true,
    "rejected cross-directory fork must not consume the warm standby",
  );
});

nodeIt("a cold cross-directory fork claims the exact worker that validated it", async (t) => {
  const { base, prepare } = await forkFixture(t, false);
  const validateSpy = t.mock.method(RunnerPreparation, "validate");
  const abort = new AbortController();
  const preparation = new RunnerPreparation(abort.signal);
  deferCleanup(t, () => preparation[Symbol.dispose]());

  const launch = await prepare(preparation.signal);
  assert.equal(validateSpy.mock.callCount(), 1);
  const validatedWorker = await validateSpy.mock.calls[0]?.result;
  assert.ok(validatedWorker !== undefined, "cold fork must keep a reusable preflight worker");
  deferCleanup(t, async () => {
    if (validatedWorker.exitCode === null && validatedWorker.signalCode === null) {
      const exited = once(validatedWorker, "exit");
      trySignalChildTree(validatedWorker, "SIGKILL");
      await exited;
    }
  });

  preparation.bind(launch);
  let spawnedNotified = false;
  const claimed = preparation.claim(
    {
      base,
      rootId: launch.rootId,
      token: randomUUID(),
      firstId: launch.id,
      control: undefined,
    },
    runDirectory(base, launch.id),
    {
      spawned: () => {
        spawnedNotified = true;
      },
      release: () => undefined,
      reaped: () => undefined,
    },
  );
  assert.equal(claimed.kind, "spawned");
  assert.equal(spawnedNotified, true);
  assert.equal(claimed.child, validatedWorker, "claim must reuse the exact validated worker");
});
