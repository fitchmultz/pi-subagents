import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodemodeExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function appendReport(manager: SessionManager, id: string, details: object = {}) {
  return manager.appendCustomMessageEntry("agent-completion", "Private report body", true, {
    owner: manager.getSessionId(),
    id,
    name: "Builder",
    completed: true,
    reportVersion: 1,
    result: { status: "completed" },
    ...details,
  });
}

async function openParent(t: TestContext, file?: string) {
  const agentDir = getPiAgentDir();
  const cwd = homedir();
  const manager =
    file !== undefined
      ? SessionManager.open(file)
      : SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const { session, faux, dispose } = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
    async configure(pi) {
      agents(pi);
      await createCodemodeExtension({ mode: "on", models: false })(pi);
    },
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        await dispose();
      }
    }
  };
  t.after(close);
  session.setActiveToolsByName(["codemode", "agent_runs"]);
  const tool = session.agent.state.tools.find(({ name }) => name === "agent_runs");
  assert.ok(tool);
  const run = (args: object) => tool.execute(randomUUID(), args);
  const pending = (offset = 0) => run({ action: "unhandled", offset });
  const ids = async () =>
    records(record((await pending()).details)["runs"]).map((row) => row["id"]);
  return { manager, session, faux, run, pending, ids, close };
}

const rollover = "Automatic context rollover recovery record.\nEarlier task";

nodeTest(
  "report decisions survive codemode, restart, and automatic rollovers on their branch",
  async (t) => {
    const { manager, session, faux, ids, close } = await openParent(t);
    const first = randomUUID();
    const second = randomUUID();
    appendReport(manager, randomUUID(), { reportVersion: undefined });
    appendReport(manager, randomUUID(), { owner: randomUUID() });
    const message = appendReport(manager, first);
    manager.appendContextEdit(message, null);
    assert.deepEqual(await ids(), []);
    manager.appendContextEdit(message, { content: "Edited report body" });
    manager.appendCustomEntry("agent-results-handled", { owner: randomUUID(), ids: [first] });
    manager.appendCustomEntry("agent-results-handled", {
      owner: manager.getSessionId(),
      ids: [second],
    });
    appendReport(manager, second, { result: undefined, status: "interrupted" });
    for (const reason of ["threshold", "overflow", "rollover"]) {
      manager.appendCompaction(rollover, null, 100, { posthorse: 1, reason });
    }
    const beforeReview = text(manager.getLeafId());
    assert.deepEqual(await ids(), [first, second]);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `const page = JSON.parse(await tools.agent_runs({action:"unhandled"}));
          return await tools.agent_runs({action:"handled", id:page.runs[0].id});`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Reviewed."),
    ]);
    await session.prompt("Act on the first report.");
    assert.deepEqual(await ids(), [second]);
    manager.appendCompaction(rollover, null, 100, { posthorse: 1, reason: "rollover" });
    await close();
    const reopened = await openParent(t, text(manager.getSessionFile()));
    assert.deepEqual(await reopened.ids(), [second]);
    await reopened.session.navigateTree(beforeReview, { summarize: false });
    assert.deepEqual(await reopened.ids(), [first, second]);
    for (const [summary, details] of [
      [rollover, { posthorse: 1, reason: "explicit" }],
      ["Native compact", undefined],
      ["Unrelated handoff", { posthorse: 1, reason: "threshold" }],
    ] as const) {
      reopened.manager.appendCompaction(summary, beforeReview, 100, details);
      assert.deepEqual(await reopened.ids(), []);
      await assert.rejects(
        reopened.run({ action: "handled", id: first }),
        /No matching child report/u,
      );
      await reopened.session.navigateTree(beforeReview, { summarize: false });
    }
  },
);

nodeTest(
  "pending report pages omit bodies and resolve decisions atomically by run ID",
  async (t) => {
    const { manager, pending, run, ids } = await openParent(t);
    const first = "deadbeef-1111-4111-8111-111111111111";
    const second = "deadbeef-2222-4222-8222-222222222222";
    const more = Array.from(
      { length: 49 },
      (_, index) => `feed${String(index).padStart(3, "0")}0-1111-4111-8111-111111111111`,
    );
    appendReport(manager, first);
    appendReport(manager, second, { result: { status: "failed" } });
    for (const id of more) {
      appendReport(manager, id);
    }
    const response = await pending();
    assert.doesNotMatch(textAt(response.content), /Private report body/u);
    const page = record(response.details);
    assert.equal(page["total"], 51);
    assert.equal(page["nextOffset"], 50);
    const rows = records(page["runs"]);
    assert.equal(rows.find((row) => row["id"] === second)?.["status"], "failed");
    const tail = records(record((await pending(50)).details)["runs"]);
    assert.equal(tail.length, 1);
    assert.deepEqual(
      new Set([...rows, ...tail].map((row) => row["id"])),
      new Set([first, second, ...more]),
    );
    for (const invalid of ["deadbeef", "feed000", "Builder", randomUUID()]) {
      await assert.rejects(run({ action: "handled", ids: [first, invalid] }), /ambiguous|report/iu);
    }
    assert.ok((await ids()).includes(first), "a partially valid batch cannot handle a report");
    await run({ action: "handled", ids: ["DEADBEEF-1", second] });
    await run({ action: "handled", id: second });
    assert.deepEqual(new Set(await ids()), new Set(more));
  },
);

nodeTest("a continuation decision handles a late report only on its own branch", async (t) => {
  const cwd = homedir();
  const agentDir = getPiAgentDir();
  const manager = SessionManager.inMemory(cwd);
  const owner = manager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const child = SessionManager.create(cwd, base);
  child.appendMessage({ role: "user", content: "Do the assignment.", timestamp: Date.now() });
  child.appendMessage(fauxAssistantMessage("The assignment is complete."));
  const launch = {
    ...usageLaunch(text(child.getSessionFile())),
    owner,
    sessionId: child.getSessionId(),
    cwd,
    agentDir,
  };
  const dir = runDirectory(base, launch.id);
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "result.json"), {
    owner,
    id: launch.id,
    status: "completed",
    endedAt: Date.now(),
  });
  // Stand in for a resident child actor; this test exercises the parent's continuation decision.
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: randomUUID() });
  const { session, pi, context, dispose } = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
  });
  t.after(dispose);
  const ownerContext = {
    base,
    owner,
    pi,
    ctx: context,
    shutdown: new AbortController().signal,
    scanCompletions: () => undefined,
    report: (message: string) => assert.fail(message),
  };
  const handled = async () => {
    const reply = await executeOwnerRuns(ownerContext, { action: "inspect", id: launch.id });
    return record(reply.details)["handled"];
  };
  const before = manager.appendCustomEntry("before-continuation", {});
  assert.equal(await handled(), undefined);
  await executeOwnerRuns(ownerContext, { action: "continue", id: launch.id, prompt: "Follow up" });
  appendReport(manager, launch.id);
  assert.equal(await handled(), true);
  await session.navigateTree(before, { summarize: false });
  appendReport(manager, launch.id);
  assert.equal(await handled(), false);
});
