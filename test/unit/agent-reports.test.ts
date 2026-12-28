import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createCodemodeExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { branchReports } from "../../src/agent/reports.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

async function main(t: TestContext, file?: string) {
  const agentDir = getPiAgentDir();
  const cwd = text(process.env.HOME);
  const manager =
    file !== undefined
      ? SessionManager.open(file)
      : SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const native = await createNativeSessionFixture({
    cwd,
    agentDir,
    sessionManager: manager,
    async configure(pi) {
      agents(pi);
      await createCodemodeExtension({ mode: "on", models: false })(pi);
    },
  });
  const { session, faux } = native;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    }
  };
  t.after(close);
  session.setActiveToolsByName(["codemode", "agent_runs"]);
  const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
  assert.ok(tool);
  const run = (args: object) => tool.execute(randomUUID(), args);
  const pending = async (offset = 0) => {
    const reply = await run({ action: "unhandled", offset });
    assert.doesNotMatch(textAt(reply.content), /report body/u);
    return record(reply.details);
  };
  const ids = async () => records((await pending()).runs).map((row) => row.id);
  const owner = manager.getSessionId();
  const report = (id: string, overrides = {}) =>
    manager.appendCustomMessageEntry("agent-completion", "report body", true, {
      owner,
      id,
      name: "Builder",
      completed: true,
      reportVersion: 1,
      result: { status: "completed" },
      ...overrides,
    });
  const markers = () =>
    manager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === "agent-results-handled" ? [entry.data] : [],
      );
  return { owner, manager, report, run, pending, ids, markers, session, faux, close };
}

nodeTest(
  "native report decisions follow the active branch through codemode, restart and rollovers",
  async (t) => {
    const { manager, session, faux, owner, report, markers, ids, close } = await main(t);
    const a = randomUUID();
    const b = randomUUID();
    report(randomUUID(), { reportVersion: undefined });
    report(randomUUID(), { owner: "fork-source" });
    const first = report(a);
    manager.appendContextEdit(first, null);
    assert.deepEqual(await ids(), []);
    manager.appendContextEdit(first, { content: "Edited report body" });
    manager.appendCustomEntry("agent-results-handled", { owner: "fork-source", ids: [a] });
    manager.appendCustomEntry("agent-results-handled", { owner, ids: [b] });
    report(b, { result: undefined, status: "interrupted" });
    const recovery = "Automatic context rollover recovery record.\nEarlier task";
    for (const reason of ["threshold", "overflow", "rollover"]) {
      manager.appendCompaction(recovery, null, 100, { posthorse: 1, reason });
    }
    const beforeReview = text(manager.getLeafId());
    assert.deepEqual(await ids(), [a, b]);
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
    assert.deepEqual(markers().at(-1), { owner, ids: [a] });
    assert.deepEqual(await ids(), [b]);
    await close();
    const reopened = await main(t, text(manager.getSessionFile()));
    assert.deepEqual(await reopened.ids(), [b]);
    await reopened.session.navigateTree(beforeReview, { summarize: false });
    assert.deepEqual(await reopened.ids(), [a, b]);
    for (const [summary, details] of [
      [recovery, { posthorse: 1, reason: "explicit" }],
      ["Native compact", undefined],
      ["Other handoff", { posthorse: 1, reason: "threshold" }],
    ] as const) {
      reopened.manager.appendCompaction(summary, beforeReview, 100, details);
      assert.deepEqual(await reopened.ids(), []);
      await assert.rejects(reopened.run({ action: "handled", id: a }), /report/iu);
      await reopened.session.navigateTree(beforeReview, { summarize: false });
    }
  },
);

nodeTest(
  "report pages and atomic decisions use full IDs or unique prefixes, never names",
  async (t) => {
    const { owner, report, pending, run, markers } = await main(t);
    const a = "deadbeef-1111-4111-8111-111111111111";
    const b = "deadbeef-2222-4222-8222-222222222222";
    report(a);
    report(b, { result: { status: "failed" } });
    for (let i = 0; i < 49; i++) {
      report(randomUUID(), { result: { status: "stopped" } });
    }
    const page = await pending();
    assert.equal(page.total, 51);
    assert.equal(page.nextOffset, 50);
    assert.deepEqual(records(page.runs)[1], { id: b, name: "Builder", status: "failed" });
    assert.equal(records((await pending(50)).runs).length, 1);
    for (const missing of ["deadbeef", "deadbee", "Builder", randomUUID()]) {
      await assert.rejects(run({ action: "handled", ids: [a, missing] }), /ambiguous|report/iu);
    }
    assert.deepEqual(markers(), []);
    await run({ action: "handled", ids: ["DEADBEEF-1", a, b] });
    await run({ action: "handled", id: b });
    assert.deepEqual(markers(), [{ owner, ids: [a, b] }]);
    assert.equal((await pending()).total, 49);
  },
);

nodeTest(
  "continuation handles a late predecessor report only on the continuing branch",
  async (t) => {
    const agentDir = getPiAgentDir();
    const manager = SessionManager.inMemory(process.cwd());
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const launch = { ...usageLaunch(path.join(base, "child.jsonl")), owner };
    const dir = runDirectory(base, launch.id);
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "result.json"), { owner, id: launch.id, status: "completed", endedAt: 2 });
    write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: randomUUID() });
    fs.writeFileSync(launch.sessionFile, "");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager: manager,
    });
    t.after(() => native.dispose());
    const before = manager.appendCustomEntry("before-continuation", {});
    await executeOwnerRuns(
      {
        base,
        owner,
        pi: native.pi,
        ctx: native.context,
        shutdown: new AbortController().signal,
        activeOverseer: () => null,
        scanCompletions: () => undefined,
        report: (message) => assert.fail(message),
      },
      { action: "continue", id: launch.id, prompt: "Follow up" },
    );
    assert.ok(fs.existsSync(path.join(dir, "successor.json")));
    const report = (status: string) =>
      manager.appendCustomMessageEntry("agent-completion", "report body", true, {
        owner,
        id: launch.id,
        completed: true,
        reportVersion: 1,
        result: { status },
      });
    report("completed");
    assert.equal(branchReports(manager).has(launch.id), true);
    assert.equal(branchReports(manager).get(launch.id), undefined);
    manager.branch(before);
    report("completed");
    assert.equal(branchReports(manager).get(launch.id)?.status, "completed");
    report("failed");
    assert.equal(branchReports(manager).get(launch.id)?.status, "failed");
  },
);
