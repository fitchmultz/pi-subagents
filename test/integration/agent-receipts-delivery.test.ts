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

nodeTest("multiple subagent completions steer at consecutive tool boundaries", async (t) => {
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
