import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import agents from "../../src/agent/index.ts";
import { notifications, release } from "../../src/agent/notifications.ts";
import { writeLiveOverseer } from "../../src/agent/overseer.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function assertSiblingDelivery(
  manager: SessionManager,
  id: string,
  supported: boolean,
  seen: number[],
) {
  const entries = manager.getEntries();
  const notices = entries.filter(
    (e) => e.type === "custom_message" && e.customType === "agent-completion",
  );
  assert.deepEqual(seen, supported ? [1, 2] : [1, 2, 3]);
  const receipts = entries.filter(
    (e) => e.type === "custom" && e.customType === "agent-inspection-receipt",
  );
  if (supported) {
    const result = entries.find((e) => e.type === "message" && e.message.role === "toolResult");
    assert.ok(result);
    assert.equal(receipts.length, 1);
    assert.partialDeepStrictEqual(receipts[0], { data: { id, entryId: result.id } });
    assert.equal(notices.length, 1);
    assert.partialDeepStrictEqual(notices[0], { details: { id: "second" } });
  } else {
    assert.equal(receipts.length, 0);
    assert.equal(notices.length, 2);
  }
}

for (const scenario of [
  "full",
  "already queued",
  "unread sibling",
  "reused ID",
  "changed report",
  "overseer",
  "partial",
  "filtered tool",
  "filtered request",
  "nested",
  "aborted request",
  "missing output",
  "ordinary",
] as const) {
  nodeTest(`inspection completion: ${scenario}`, async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "pi-inspect-"));
    const manager = SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = ownerDirectory(getPiAgentDir(), owner);
    fs.mkdirSync(base, { recursive: true });
    const launch = { ...usageLaunch(path.join(root, "child.jsonl")), owner };
    const { id } = launch;
    const directory = path.join(base, id);
    const report = "unique complete child report 🐴";
    const host = { supported: false };
    let nestedRead = false;
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: getPiAgentDir(),
      sessionManager: manager,
      configure(pi) {
        agents(pi);
        pi.on("turn_end", (event) => {
          host.supported = "acknowledgeFollowUp" in event;
        });
        if (scenario === "filtered tool") {
          pi.on("tool_result", () => ({ content: [{ type: "text", text: "only summary" }] }));
        }
        if (scenario === "filtered request") {
          pi.on("context", (event) => {
            for (const message of event.messages) {
              if (message.role === "toolResult") {
                message.content = [{ type: "text", text: "only summary" }];
              }
            }
          });
        }
        if (scenario === "nested") {
          pi.registerTool({
            name: "inspect_summary",
            label: "Inspect summary",
            description: "Expose only a summary of a nested call",
            parameters: Type.Object({}),
            async execute(_call, _args, _signal, _update, ctx) {
              const inner = await ctx.executeTool("agent_runs", { action: "inspect", id });
              nestedRead =
                !inner.isError &&
                inner.result.content.some(
                  (block) => block.type === "text" && block.text.includes(report),
                );
              return { content: [{ type: "text", text: "only summary" }], details: {} };
            },
          });
        }
      },
    });
    const { session, faux } = native;
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });
    const seen: number[] = [];
    faux.setResponses([
      async () => {
        write(path.join(directory, "launch.json"), launch);
        if (scenario !== "missing output") {
          fs.writeFileSync(path.join(directory, "output.txt"), report);
        }
        if (scenario === "overseer") {
          writeLiveOverseer(base, { enabled: true, judge: "off", structuralCheckpoints: false });
        }
        write(path.join(directory, "result.json"), { id, owner, status: "completed", endedAt: 2 });
        if (
          scenario === "already queued" ||
          scenario === "ordinary" ||
          scenario === "changed report"
        ) {
          await waitFor(
            () =>
              session.agent
                .peekQueuedMessages()
                .some((m) => m.role === "custom" && m.customType === "agent-completion"),
            "native follow-up admission before the parent chooses its tool",
          );
        }
        if (scenario === "changed report") {
          fs.writeFileSync(path.join(directory, "output.txt"), "replacement");
        }
        if (scenario === "ordinary") {
          return fauxAssistantMessage("Wait");
        }
        if (scenario === "reused ID" || scenario === "unread sibling") {
          const second = path.join(base, "second");
          write(path.join(second, "launch.json"), { ...launch, id: "second", rootId: "second" });
          fs.writeFileSync(path.join(second, "output.txt"), `${report} #2`);
          write(path.join(second, "result.json"), {
            id: "second",
            owner,
            status: "completed",
            endedAt: 3,
          });
          if (scenario === "reused ID") {
            return fauxAssistantMessage(
              [id, "second"].map((run) =>
                fauxToolCall("agent_runs", { action: "inspect", id: run }, { id: "same" }),
              ),
              { stopReason: "toolUse" },
            );
          }
        }
        const call =
          scenario === "nested"
            ? fauxToolCall("inspect_summary", {})
            : fauxToolCall("agent_runs", {
                action: "inspect",
                id,
                ...(scenario === "partial" ? { length: 8 } : {}),
              });
        return fauxAssistantMessage(call, { stopReason: "toolUse" });
      },
      ...Array.from({ length: 3 }, () => (context: TranscriptContext) => {
        seen.push(
          context.messages.filter((m) => JSON.stringify(m.content).includes(report)).length,
        );
        return scenario === "aborted request" && seen.length === 1
          ? fauxAssistantMessage("", { stopReason: "aborted" })
          : fauxAssistantMessage("Done");
      }),
    ]);
    await session.prompt("Read the report");
    await session.waitForIdle();
    const deduped =
      host.supported &&
      (scenario === "full" || scenario === "already queued" || scenario === "reused ID");
    const runs = scenario === "reused ID" ? 2 : 1;
    if (scenario === "unread sibling") {
      assertSiblingDelivery(manager, id, host.supported, seen);
    } else {
      const notices = manager
        .getEntries()
        .filter((e) => e.type === "custom_message" && e.customType === "agent-completion");
      assert.equal(notices.length, deduped ? 0 : runs);
    }
    if (scenario === "nested") {
      assert.equal(nestedRead, true);
    }
    if (deduped || scenario === "ordinary") {
      assert.deepEqual(seen, [runs]);
    }
    if (
      scenario === "filtered request" ||
      scenario === "filtered tool" ||
      scenario === "changed report" ||
      scenario === "partial" ||
      scenario === "nested"
    ) {
      assert.deepEqual(seen, [0, 1]);
    }
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    release(owner, id);
    release(owner, "second");
    const reopened = SessionManager.open(file);
    assert.deepEqual(notifications({ sessionManager: reopened }, base, owner).notices, []);
  });
}
