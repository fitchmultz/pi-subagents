import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import agents from "../../src/agent/index.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { assertDefined, record } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

async function completionParent(
  t: TestContext,
  runs: readonly string[],
  configure: ExtensionFactory,
) {
  const root = fs.mkdtempDisposableSync(path.join(tmpdir(), "pi-agent-completion-"));
  deferCleanup(t, () => root.remove());
  const agentDir = getPiAgentDir();
  const manager = SessionManager.create(root.path, path.join(root.path, "sessions"));
  const owner = manager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  deferCleanup(t, () => fs.rmSync(base, { recursive: true, force: true }));
  for (const id of runs) {
    write(path.join(base, id, "launch.json"), {
      ...usageLaunch(path.join(root.path, `${id}.jsonl`)),
      id,
      rootId: id,
      owner,
    });
  }
  const native = await createNativeSessionFixture({
    cwd: root.path,
    agentDir,
    sessionManager: manager,
    async configure(pi) {
      agents(pi);
      await configure(pi);
    },
  });
  const { session } = native;
  deferCleanup(t, () => native.dispose());
  deferCleanup(t, async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  });
  return {
    ...native,
    publish(id: string, endedAt: number) {
      fs.writeFileSync(path.join(base, id, "output.txt"), `Finished ${id}.`);
      write(path.join(base, id, "result.json"), { id, owner, status: "completed", endedAt });
    },
    publishedIds() {
      const file = manager.getSessionFile();
      assertDefined(file);
      return SessionManager.open(file)
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "agent-completion"
            ? [record(entry.details)["id"]]
            : [],
        );
    },
  };
}

nodeTest(
  "a queued completion stays deduplicated across async turn_end while a dropped completion recovers",
  async (t) => {
    const dropped = "completed-child-dropped";
    const queued = "queued-child-race";
    const releaseStream = Promise.withResolvers<null>();
    const releaseTurnEnd = Promise.withResolvers<null>();
    let streaming = false;
    let turnEndStarted = false;
    const parent = await completionParent(t, [dropped, queued], (pi) => {
      // A later extension awaits I/O while the native turn boundary holds queued messages.
      pi.on("turn_end", async () => {
        turnEndStarted = true;
        await releaseTurnEnd.promise;
      });
    });
    const { session, faux } = parent;
    deferCleanup(t, () => {
      releaseStream.resolve(null);
      releaseTurnEnd.resolve(null);
    });
    faux.setResponses([
      async () => {
        streaming = true;
        await releaseStream.promise;
        return fauxAssistantMessage("Parent turn complete.");
      },
      fauxAssistantMessage("Handled the queued completion."),
      fauxAssistantMessage("Handled the recovered completion."),
    ]);
    const queuedIds = () =>
      session.agent
        .peekQueuedMessages()
        .flatMap((message) =>
          message.role === "custom" && message.customType === "agent-completion"
            ? [record(message.details)["id"]]
            : [],
        );
    const prompt = session.prompt("Run streaming parent turn");
    await waitFor(() => streaming, "the held parent model request");
    parent.publish(dropped, 10);
    await waitFor(() => queuedIds().includes(dropped), "the first native completion queued");
    session.clearQueue();
    parent.publish(queued, 20);
    await waitFor(() => queuedIds().includes(queued), "the second native completion queued");
    releaseStream.resolve(null);
    await waitFor(() => turnEndStarted, "the async turn_end boundary");
    assert.deepEqual(queuedIds(), [queued], "the queued completion survives the open boundary");
    releaseTurnEnd.resolve(null);
    await prompt;
    await session.waitForIdle();
    assert.deepEqual(
      parent.publishedIds(),
      [queued, dropped],
      "the dropped completion recovers exactly once after the queued one drains",
    );
  },
);

for (const { name, late, clear, freshAfterReload } of [
  { name: "a user prompt after streaming Stop", late: false, clear: true, freshAfterReload: false },
  {
    name: "a user prompt after a child finishes while stopped and reloaded",
    late: false,
    clear: true,
    freshAfterReload: true,
  },
  {
    name: "a user prompt after Stop in a later turn_end hook",
    late: true,
    clear: true,
    freshAfterReload: false,
  },
  {
    name: "a user prompt after abort without clearing in a later hook",
    late: true,
    clear: false,
    freshAfterReload: false,
  },
]) {
  nodeTest(`One receipt per pending report on ${name}, including across reload`, async (t) => {
    const cleared = ["stop-cleared-first", "stop-cleared-second"] as const;
    const fresh = "stop-independent-child";
    const atBoundary = Promise.withResolvers<null>();
    const finishBoundary = Promise.withResolvers<null>();
    let heldBoundary = false;
    const settlement = { hasExactQueue: false };
    const parent = await completionParent(t, [...cleared, fresh], (pi) => {
      pi.on("agent_settled", (event) => {
        if (event.aborted) {
          settlement.hasExactQueue = "pendingCustomMessages" in event;
        }
      });
      pi.on("turn_end", async () => {
        if (late && !heldBoundary) {
          heldBoundary = true;
          atBoundary.resolve(null);
          await finishBoundary.promise;
        }
      });
    });
    const { session, faux, pi } = parent;
    const opened = Promise.withResolvers<null>();
    const finish = Promise.withResolvers<null>();
    deferCleanup(t, () => {
      finish.resolve(null);
      finishBoundary.resolve(null);
    });
    const observed: { reports: string[]; resumed: boolean }[] = [];
    const observe = ({ messages }: TranscriptContext) => {
      const text = messages.map(({ content }) => JSON.stringify(content));
      observed.push({
        reports: text.flatMap((body) =>
          [...cleared, fresh, "Discard with Stop."].filter((id) => body.includes(id)),
        ),
        resumed: text.some((body) => body.includes("Resume now")),
      });
      return fauxAssistantMessage("Acknowledged.");
    };
    faux.setResponses([
      async () => {
        opened.resolve(null);
        await finish.promise;
        return fauxAssistantMessage("Interrupted.");
      },
      observe,
      observe,
    ]);

    session.agent.steeringMode = "all";
    const prompt = session.prompt("Work until stopped");
    await opened.promise;
    for (const [index, id] of cleared.entries()) {
      parent.publish(id, 10 + index);
    }
    await waitFor(
      () =>
        session.agent
          .peekQueuedMessages()
          .filter(
            (message) => message.role === "custom" && message.customType === "agent-completion",
          ).length === cleared.length,
      "both child reports in native steering",
    );
    if (clear) {
      pi.sendMessage(
        { customType: "stop-generic", content: "Discard with Stop.", display: true },
        { deliverAs: "followUp", triggerTurn: true },
      );
    }
    if (late) {
      finish.resolve(null);
      await atBoundary.promise;
    }
    if (clear) {
      session.clearQueue();
    }
    const stopped = session.abort();
    finish.resolve(null);
    finishBoundary.resolve(null);
    await stopped;
    await prompt;

    const inspect = async (id: string) => {
      const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
      assertDefined(tool);
      const reply = await tool.execute(`inspect-${id}`, { action: "inspect", id });
      assert.equal(record(reply.details)["status"], "completed");
      await session.waitForIdle();
    };
    const stoppedReceipts = parent.publishedIds();
    if (clear) {
      assert.deepEqual(stoppedReceipts, [], "Stop does not publish cleared reports");
    }
    await inspect(cleared[0]);
    await session.reload();
    await inspect(cleared[1]);
    assert.deepEqual(observed, [], "inspection and reload do not wake cleared reports");
    assert.deepEqual(
      parent.publishedIds(),
      stoppedReceipts,
      "inspection and reload add no receipts",
    );
    if (freshAfterReload) {
      parent.publish(fresh, 20);
      // Inspect completes a real coordinator scan for the newly saved result.
      await inspect(fresh);
      assert.equal(faux.state.callCount, 1, "a new child report cannot lift Stop");
      assert.deepEqual(parent.publishedIds(), [], "the fresh report is still undispatched");
    }
    // Reload restores settings, so explicitly keep the existing retained-lane order.
    session.agent.steeringMode = "all";
    await session.prompt("Resume now");
    await session.waitForIdle();
    const expected = freshAfterReload ? [...cleared, fresh] : cleared;
    if (!late || !clear || settlement.hasExactQueue) {
      assert.deepEqual(
        observed,
        [{ reports: expected, resumed: true }],
        "the first legitimate request contains the reports in completion order",
      );
    }
    assert.deepEqual(parent.publishedIds(), expected, "one native receipt per report");
  });
}

nodeTest("one-at-a-time steering delivers at consecutive tool boundaries", async (t) => {
  const runs = ["mid-loop-first", "mid-loop-second"];
  const parent = await completionParent(t, runs, (pi) => {
    pi.registerTool({
      name: "loop_step",
      label: "Loop step",
      description: "Keep the native parent tool loop running",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "Step complete" }], details: {} };
      },
    });
  });
  const { session, faux } = parent;
  session.agent.steeringMode = "one-at-a-time";
  const steer = t.mock.method(session.agent, "steer");
  const seenPerTurn: string[][] = [];
  const toolStep = () =>
    fauxAssistantMessage(fauxToolCall("loop_step", {}), { stopReason: "toolUse" });
  const observe = ({ messages }: TranscriptContext) => {
    seenPerTurn.push(
      runs.filter((id) =>
        messages.some((message) => JSON.stringify(message.content).includes(`Finished ${id}.`)),
      ),
    );
  };
  faux.setResponses([
    async () => {
      for (const [index, id] of runs.entries()) {
        parent.publish(id, 10 + index);
      }
      await waitFor(
        () => steer.mock.callCount() === runs.length,
        "both completions steered before the first tool boundary",
      );
      return toolStep();
    },
    (context) => {
      observe(context);
      return toolStep();
    },
    (context) => {
      observe(context);
      return fauxAssistantMessage("Received both notices in the active tool loop.");
    },
  ]);
  await session.prompt("Work continuously");
  await session.waitForIdle();
  assert.deepEqual(seenPerTurn, [["mid-loop-first"], runs]);
  assert.deepEqual(parent.publishedIds(), runs);
});
