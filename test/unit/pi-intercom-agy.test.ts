import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { Completion } from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { inspectConversationLineage } from "../../src/pi-intercom/agy/delivery.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { AgyInboundQueue, applyHookTransition } from "../../src/pi-intercom/agy/inbound-queue.ts";
import {
  parseObserveCliArgs,
  readPaneConversationId,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { agyPeerId, parseWakeCredentials } from "../../src/pi-intercom/agy/paths.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { formatExternalAgentNotice } from "../../src/pi-intercom/harness/delivery.ts";
import {
  harnessSubagentsStatusPath,
  listHarnessSubagentsStatuses,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import {
  buildTestLaunch,
  seedStoredRun,
  spawnDetachedSleeper,
} from "../support/agy-unit-fixtures.ts";
import { text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";

function sampleSession(): SessionInfo {
  return {
    id: agyPeerId("conv-12345678"),
    name: "agy-demo",
    cwd: "/tmp/demo",
    model: "agy (Gemini 4 Neon (Low))",
    status: "idle",
  };
}

nodeTest(
  "readAgyLastMessage reads latest completed PLANNER_RESPONSE and full transcript fallback",
  (t) => {
    const dir = mkdtempSync(path.join(text(process.env["HOME"]), "agy-transcript-"));
    deferCleanup(t, () => removeTempDir(dir));
    const transcriptPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");
    const fullBody = `Full untruncated response: ${"x".repeat(40)}`;

    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({
          step_index: 0,
          source: "USER",
          type: "USER_INPUT",
          status: "DONE",
          content: "hi",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "First answer",
        }),
        JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Truncated...",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          content: "",
          error: "upstream quota error",
        }),
      ].join("\n")}\n`,
    );
    writeFileSync(
      fullPath,
      `${JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: fullBody,
      })}\n`,
    );

    const page1 = readAgyLastMessage(transcriptPath, sampleSession(), { offset: 0, limit: 20 });
    assert.ok(!("error" in page1));
    assert.equal(page1.entryId, "step-4");
    assert.equal(page1.text, fullBody.slice(0, 20));
    assert.equal(page1.totalLength, fullBody.length);
    assert.equal(page1.nextOffset, 20);
    assert.deepEqual(page1.latestTurnError, { entryId: "step-5", error: "upstream quota error" });

    const page2 = readAgyLastMessage(transcriptPath, sampleSession(), {
      entryId: "step-4",
      offset: 20,
      limit: 100,
    });
    assert.ok(!("error" in page2));
    assert.equal(page2.text, fullBody.slice(20));
    assert.equal(page2.nextOffset, undefined);

    const earlier = readAgyLastMessage(transcriptPath, sampleSession(), { entryId: "step-2" });
    assert.ok(!("error" in earlier));
    assert.equal(earlier.text, "First answer");

    const missing = readAgyLastMessage(transcriptPath, sampleSession(), { entryId: "step-999" });
    assert.ok("error" in missing);
  },
);

nodeTest("parseWakeCredentials validates loopback address and required CSRF token", () => {
  for (const [input, expected] of [
    [
      [
        "ANTIGRAVITY_LS_ADDRESS=localhost:61871",
        "ANTIGRAVITY_CSRF_TOKEN=tok-abc-123",
        "ANTIGRAVITY_AGENTAPI_EXE=/usr/local/bin/agy",
      ].join("\n"),
      {
        lsAddress: "localhost:61871",
        csrfToken: "tok-abc-123",
        agentApiExe: "/usr/local/bin/agy",
      },
    ],
    [
      "ANTIGRAVITY_LS_ADDRESS=127.0.0.1:4242\nANTIGRAVITY_CSRF_TOKEN=t",
      { lsAddress: "127.0.0.1:4242", csrfToken: "t" },
    ],
    ["ANTIGRAVITY_LS_ADDRESS=example.com:443\nANTIGRAVITY_CSRF_TOKEN=tok", undefined],
    ["ANTIGRAVITY_LS_ADDRESS=localhost:61871\n", undefined],
  ] as const) {
    assert.deepEqual(parseWakeCredentials(input), expected, input);
  }
});

nodeTest(
  "inspectConversationLineage only classifies a present subagentSpec as a subagent",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env["HOME"]), "agy-lineage-"));
    deferCleanup(t, () => removeTempDir(dir));
    const executable = path.join(dir, "fake-agentapi.mjs");
    const inspect = async (metadata: Record<string, unknown>) => {
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          `console.log(${JSON.stringify(JSON.stringify({ response: { conversationMetadata: { metadata } } }))});`,
        ].join("\n"),
        { mode: 0o755 },
      );
      return await inspectConversationLineage(
        { lsAddress: "localhost:54321", csrfToken: "token", agentApiExe: executable },
        "conv-lineage-1234",
      );
    };
    for (const [metadata, isSubagent] of [
      [{ parentConversationId: "", nestingDepth: 0 }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: null }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: false }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: "" }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: { role: "worker" } }, true],
      [{ parentConversationId: "conv-parent-1234", nestingDepth: 0 }, true],
      [{ parentConversationId: "", nestingDepth: 2 }, true],
    ] as const) {
      const lineage = await inspect(metadata);
      assert.equal(lineage?.isSubagent, isSubagent, JSON.stringify(metadata));
    }
  },
);

nodeTest(
  "applyHookTransition drains queued inbound on PreInvocation/Stop and always allows PreToolUse",
  () => {
    const queue = new AgyInboundQueue();
    assert.equal(queue.remember("msg-1"), true);
    assert.equal(queue.remember("msg-1"), false);
    queue.enqueue("msg-1", "Hello from Pi");

    const preTool = applyHookTransition(
      { hookEventName: "PreToolUse", toolName: "invoke_subagent" },
      queue,
    );
    assert.equal(preTool.status, "tool: invoke_subagent");
    assert.deepEqual(preTool.response, { decision: "allow" });
    assert.equal(queue.length, 1);

    const preInv = applyHookTransition({ hookEventName: "PreInvocation" }, queue);
    assert.equal(preInv.status, "working");
    assert.deepEqual(preInv.response, {
      injectSteps: [{ systemMessage: { systemMessage: "Hello from Pi" } }],
    });
    assert.equal(queue.length, 0);
    assert.equal(queue.hasPending, true);
    preInv.batch?.commit();
    assert.equal(queue.hasPending, false);

    const postQueue = new AgyInboundQueue();
    postQueue.enqueue("post-1", "Post invocation batch");
    const postInv = applyHookTransition({ hookEventName: "PostInvocation" }, postQueue);
    assert.equal(postInv.status, "working");
    assert.deepEqual(postInv.response, {
      injectSteps: [{ systemMessage: { systemMessage: "Post invocation batch" } }],
      terminationBehavior: "force_continue",
    });
    assert.ok(postInv.batch);
    postInv.batch.commit();
    assert.deepEqual(applyHookTransition({ hookEventName: "PostInvocation" }, postQueue), {
      status: "working",
      response: {},
    });

    queue.enqueue("msg-2", "Queued before stop");
    const stopContinue = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      queue,
    );
    assert.equal(stopContinue.status, "working");
    assert.deepEqual(stopContinue.response, { decision: "continue", reason: "Queued before stop" });

    stopContinue.batch?.commit();
    queue.enqueue("msg-3", "Canceled turn should not continue");
    const stopCanceled = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "USER_CANCELED" },
      queue,
    );
    assert.equal(stopCanceled.status, "idle");
    assert.deepEqual(stopCanceled.response, {});
    assert.equal(queue.length, 1);
    const stopNotFullyIdle = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "USER_CANCELED", fullyIdle: false },
      queue,
    );
    assert.deepEqual(stopNotFullyIdle, { status: "working", response: {} });
    assert.equal(queue.length, 1);
  },
);

nodeTest(
  "AgyInboundQueue reserves rollback space and releases it only on commit or clear",
  async () => {
    const queue = new AgyInboundQueue();
    const drained: string[] = [];
    const evicted: string[] = [];

    for (let index = 0; index < 64; index += 1) {
      const id = `notice-${index}`;
      assert.equal(queue.remember(id), true);
      queue.enqueue(id, `Body ${index}`, {
        onDrain: () => drained.push(id),
        onEvict: () => evicted.push(id),
      });
    }
    assert.equal(queue.enqueue("notice-64", "overflow"), "full");
    const pending = queue.take();
    assert.ok(pending);
    assert.equal(queue.enqueue("notice-64", "overflow"), "full");
    const ready = queue.waitForCapacity();
    pending.rollback();
    assert.equal(await Promise.race([ready, Promise.resolve("waiting")]), "waiting");
    assert.equal(queue.enqueue("notice-64", "overflow"), "full");
    assert.equal(evicted.length, 0);
    assert.equal(drained.length, 0);
    assert.equal(queue.remember("notice-0"), false);

    const batch = queue.take();
    assert.ok(batch !== undefined);
    assert.match(batch.text, /^Body 0/);
    assert.match(batch.text, /Body 63$/);
    batch.commit();
    await ready;
    assert.equal(drained.length, 64);
    assert.equal(drained[0], "notice-0");
    assert.equal(drained[63], "notice-63");
    assert.equal(evicted.length, 0);
    assert.equal(queue.remember("notice-1"), false);

    assert.equal(queue.remember("notice-clear"), true);
    queue.enqueue("notice-clear", "Pending at shutdown", {
      onDrain: () => drained.push("notice-clear"),
      onEvict: () => evicted.push("notice-clear"),
    });
    queue.clear();
    assert.equal(queue.length, 0);
    assert.deepEqual(evicted, ["notice-clear"]);
    assert.equal(queue.remember("notice-clear"), true);
  },
);

nodeTest("formatExternalAgentNotice explains how to inspect or continue a completion", () => {
  const completion: Completion = {
    id: "run-12345678-aaaa",
    owner: "agy-conv-1",
    message: {
      customType: "agent-completion",
      origin: { kind: "agent", name: "test" },
      content: "Child finished auditing auth routes.",
      display: true,
      details: { id: "run-12345678-aaaa", result: { status: "completed" } },
    },
  };
  const formatted = formatExternalAgentNotice(completion);
  assert.equal(formatted.title, "Child run completed (run-1234)");
  assert.match(formatted.text, /Child run completed.*run-12345678-aaaa/);
  assert.match(formatted.text, /agent_runs/);
  assert.match(formatted.text, /Child finished auditing auth routes\./);
});

nodeTest(
  "observe-cli parses arguments and resolves target conversation from flag or tmux pane",
  (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env["HOME"]), "agy-obs-cli-"));
    deferCleanup(t, () => removeTempDir(fakeHome));
    const convPane = "conv-pane-11112222";
    const convFlag = "conv-flag-33334444";

    assert.deepEqual(parseObserveCliArgs(["--pane", "%42", "--wait-on-empty", "run-abc12345"]), {
      paneId: "%42",
      runId: "run-abc12345",
      waitOnEmpty: true,
      help: false,
    });
    assert.deepEqual(parseObserveCliArgs(["-c", convPane]), {
      conversationId: convPane,
      waitOnEmpty: false,
      help: false,
    });
    assert.throws(() => parseObserveCliArgs(["--unknown"]), /Unknown option/);
    assert.throws(() => parseObserveCliArgs(["--pane"]), /Missing value/);

    const paneDir = path.join(fakeHome, ".cache", "pocketmux", "agy");
    mkdirSync(paneDir, { recursive: true });
    writeFileSync(
      path.join(paneDir, "pane_42.json"),
      JSON.stringify({ conversation_id: convPane, agent_state: "working" }),
    );
    assert.equal(readPaneConversationId("%42", fakeHome), convPane);
    assert.equal(readPaneConversationId("invalid", fakeHome), undefined);

    assert.deepEqual(
      resolveAgyObserverTarget({ conversationId: convFlag, paneId: "%42" }, { home: fakeHome }),
      { conversationId: convFlag, source: "flag" },
    );
    assert.deepEqual(resolveAgyObserverTarget({ paneId: "%42" }, { home: fakeHome, env: {} }), {
      conversationId: convPane,
      source: "pane",
    });
    assert.throws(
      () => resolveAgyObserverTarget({ paneId: "%99" }, { home: fakeHome, env: {} }),
      /pane %99/,
    );
    assert.equal(
      resolveAgyObserverTarget({}, { home: fakeHome, env: { TMUX_PANE: "%99" } }),
      undefined,
    );
  },
);

nodeTest(
  "observe-cli active-status fallback requires verified live actor identity and rejects reused or unverified PIDs",
  { skip: process.platform === "android" && "Android replacement needs a native clock bound" },
  async (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env["HOME"]), "agy-obs-fallback-"));
    const agentDir = path.resolve(
      text(
        process.env["PI_CODING_AGENT_DIR"] ?? path.join(text(process.env["HOME"]), ".pi", "agent"),
      ),
    );
    const convNoActor = "conv-noactor-1111";
    const convUnverified = "conv-unverified-1555";
    const convReused = "conv-reused-2222";
    const convFinished = "conv-finished-3333";
    const convLive = "conv-live-4444";
    const convs = [convNoActor, convUnverified, convReused, convFinished, convLive];
    deferCleanup(t, () => {
      removeTempDir(fakeHome);
      for (const convId of convs) {
        rmSync(harnessSubagentsStatusPath("agy", convId), { force: true });
        removeTempDir(ownerDirectory(agentDir, agyPeerId(convId)));
      }
    });

    const [reusedSleeper, liveSleeper] = await Promise.all([
      spawnDetachedSleeper(t, ["/bin/sleep", "600"]),
      spawnDetachedSleeper(t, ["/bin/sleep", "600"]),
    ]);
    const reusedCurrent = ownIdentity(reusedSleeper.pid);
    const liveIdentity = ownIdentity(liveSleeper.pid);
    assert.notEqual(
      reusedCurrent.identity,
      "unverified",
      "detached sleeper leads its process group",
    );
    assert.notEqual(
      liveIdentity.identity,
      "unverified",
      "detached sleeper leads its process group",
    );
    const staleBirth =
      process.platform === "linux"
        ? reusedCurrent.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) + 1n))
        : reusedCurrent.identity.replace(/\d{4} (\d+)$/, "2000 $1");

    const seedSnapshot = (
      convId: string,
      runId: string,
      pid: number,
      updatedAt: number,
      endedAt?: number,
    ) => {
      const ownerId = agyPeerId(convId);
      const base = ownerDirectory(agentDir, ownerId);
      const launch = buildTestLaunch({
        id: runId,
        owner: ownerId,
        cwd: fakeHome,
        agentDir,
        createdAt: updatedAt - 500,
      });
      const stored = seedStoredRun(base, launch, endedAt);
      writeHarnessSubagentsStatus("agy", convId, {
        version: 1,
        conversationId: convId,
        owner: ownerId,
        mcpPid: process.pid,
        updatedAt,
        activeCount: 1,
        active: [
          {
            id: runId,
            provider: "openai-codex",
            model: "gpt-6.2-sol",
            thinking: "high",
            status: "running",
            pid,
            createdAt: updatedAt - 500,
          },
        ],
      });
      return stored;
    };

    // 1. Live unrelated PID with no actor lock.
    seedSnapshot(convNoActor, "run-no-actor", reusedSleeper.pid, 6000);

    // 2. Durable actor claim with identity "unverified" on a live PID.
    const unverifiedStored = seedSnapshot(
      convUnverified,
      "run-unverified",
      reusedSleeper.pid,
      5500,
    );
    write(path.join(unverifiedStored.runDir, "actor.lock", "process.json"), {
      pid: reusedSleeper.pid,
      identity: "unverified",
      token: "tok-unverified-stale",
    });

    // 3. Stale actor.lock whose PID was reassigned to another process.
    const reusedStored = seedSnapshot(convReused, "run-reused", reusedSleeper.pid, 5000);
    const reusedProcessFile = path.join(reusedStored.runDir, "actor.lock", "process.json");
    write(reusedProcessFile, {
      ...reusedCurrent,
      identity: staleBirth,
      token: "tok-reused-stale",
    });
    utimesSync(reusedProcessFile, new Date(0), new Date(0));

    // 4. Finished run with result.json even while a live actor exists.
    const finishedStored = seedSnapshot(convFinished, "run-finished", liveSleeper.pid, 4500, 4400);
    write(path.join(finishedStored.runDir, "actor.lock", "process.json"), {
      ...liveIdentity,
      token: "tok-finished",
    });

    // 5. Genuine live actor matching its durable birth identity.
    const liveStored = seedSnapshot(convLive, "run-live", liveSleeper.pid, 3000);
    write(path.join(liveStored.runDir, "actor.lock", "process.json"), {
      ...liveIdentity,
      token: "tok-live",
    });

    assert.equal(listHarnessSubagentsStatuses("agy").length >= 5, true);
    assert.deepEqual(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), {
      conversationId: convLive,
      source: "active-status",
    });

    const exited = once(liveSleeper.child, "exit");
    process.kill(-liveSleeper.pid, "SIGKILL");
    await exited;

    assert.equal(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), undefined);
  },
);

nodeTest(
  "AgyBridgeHub guards subagent tool calls, updates existing peer transcriptPath, and survives control server errors",
  async (t) => {
    const hub = new AgyBridgeHub(process.pid);
    const create = t.mock.method(net, "createServer");
    deferCleanup(t, () => hub.close());
    const socketPath = await hub.start();
    assert.ok(socketPath !== null);

    // 1. Valid rootConversationId without conversationId is refused as subagent.
    const missingConv = await hub.executeTool(
      { action: "status" },
      { rootConversationId: "main-root-1234" },
      undefined,
    );
    assert.equal(missingConv.isError, true);
    assert.match(text(missingConv.content[0]?.text), /available only to main agy sessions/);

    // 2. Explicit subagent is remembered and refused even when rootConversationId is later omitted.
    const subRefused = await hub.executeTool(
      { action: "status" },
      { conversationId: "sub-child-1234", rootConversationId: "main-root-1234" },
      undefined,
    );
    assert.equal(subRefused.isError, true);
    const subWithoutRoot = await hub.executeTool(
      { action: "status" },
      { conversationId: "sub-child-1234" },
      undefined,
    );
    assert.equal(subWithoutRoot.isError, true);
    assert.match(text(subWithoutRoot.content[0]?.text), /available only to main agy sessions/);

    // 3. Explicit main clears subagentIds; omitting rootConversationId for a main updates transcriptPath.
    const artifactsDir = mkdtempSync(path.join(text(process.env["HOME"]), "agy-art-"));
    deferCleanup(t, () => removeTempDir(artifactsDir));
    const logsDir = path.join(artifactsDir, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Updated transcript reply",
      })}\n`,
    );
    const clearedResult = await hub.executeTool(
      { action: "claim", message: "main-work" },
      { conversationId: "sub-child-1234", rootConversationId: "sub-child-1234" },
      undefined,
    );
    assert.equal(clearedResult.isError, false);
    const updatedResult = await hub.executeTool(
      { action: "last", to: agyPeerId("sub-child-1234") },
      { conversationId: "sub-child-1234", artifactsDir },
      undefined,
    );
    assert.notEqual(updatedResult.isError, true);
    assert.match(text(updatedResult.content[0]?.text), /Updated transcript reply/);

    // 4. Two main conversations invoking tools in the same batch must not retire the first peer.
    const [batchA, batchB] = await Promise.all([
      hub.executeTool({ action: "status" }, { conversationId: "main-batch-aaaa" }, undefined),
      hub.executeTool({ action: "status" }, { conversationId: "main-batch-bbbb" }, undefined),
    ]);
    assert.equal(batchA.isError, false);
    assert.equal(batchB.isError, false);

    // 5. Post-listen control server error does not throw unhandled 'error'.
    const server = create.mock.calls[0]?.result;
    assert.ok(server !== undefined);
    server.emit("error", new Error("synthetic control server failure"));
    await waitFor(() => hub.controlSocketPath === null, "control socket cleared after error");
  },
);
