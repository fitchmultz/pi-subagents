import { isRecord } from "../../../src/shared/unknown.ts";
import { contentText } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  CompletionNoticeSchema,
  currentRunId,
  parseJournalLine,
  parseValidated,
  readActorIdentity,
} from "./records.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function interruptedNotice(fixture) {
  const {
    call,
    completionNotice,
    manager,
    notices,
    requests,
    runDetails,
    runDir,
    runsTool,
    session,
    settled,
  } = fixture;
  const launched = await call(
    "delegate",
    { prompt: "HOLD:first", model: "single-agent-fixture/literal-model" },
    "crash",
  );
  const { id } = runDetails(launched);
  await until(() => requests().length === 1, "admitted native provider request");
  const dir = runDir(id);
  const actor = readActorIdentity(dir);
  process.kill(actor.pid, "SIGKILL");
  await until(
    () => fs.existsSync(path.join(dir, `exit-${actor.token}.json`)),
    "actor exit published",
  );
  const inspected = runDetails(await settled(launched));
  assert.equal(inspected.status, "interrupted");
  assert.equal(inspected.completed, false);
  assert.equal(inspected.nativeReceipt, notices()[0]?.id);
  assert.match(completionNotice(id), /: interrupted\./);
  await session.reload();
  await runsTool().execute("reconcile", { action: "inspect", id });
  const next = await call(
    "agent_runs",
    { action: "continue", id, prompt: "RESUME" },
    "resume-interrupted",
  );
  assert.equal(runDetails(await settled(next)).result?.status, "completed");
  assert.deepEqual(
    requests().map((r) => r.prompt),
    ["HOLD:first", "RESUME"],
  );
  assert.equal(notices().length, 2);
  assert.equal(fs.existsSync(path.join(dir, "result.json")), false);
  const { notifications } = await import("../../../src/agent/notifications.ts");
  const inventory = notifications(
    { sessionManager: manager },
    path.dirname(dir),
    manager.getSessionId(),
  );
  assert.equal(inventory.awaitedRunIds.has(id), false);
  assert.equal(inventory.paths.get(id)?.has(path.join(dir, "result.json")) ?? false, false);
  assert.deepEqual(inventory.notices, []);
}

/** @param {Fixture} fixture */
export async function verifyReceipt(fixture) {
  const {
    call,
    faux,
    fauxAssistantMessage,
    manager,
    noticeContent,
    notices,
    phase,
    requestFor,
    requests,
    resultEntries,
    root,
    runDetails,
    runDir,
    seedFile,
    session,
  } = fixture;
  const prompt = "HOLD:first\n  EXACT untouched prompt Ω\n";
  const receipt = await call(
    "delegate",
    { prompt, model: "single-agent-fixture/literal-model" },
    "launch-original",
  );
  assert.equal(receipt.isError, false, JSON.stringify(receipt));
  assert.equal(runDetails(receipt).receipt, "launch");
  const runId = runDetails(receipt).id;
  await until(
    () => requests().some((request) => request.prompt === prompt),
    "actual child native provider starts",
  );
  assert.equal(fs.existsSync(path.join(runDir(currentRunId(runId)), "result.json")), false);
  assert.equal(runDetails(receipt).completed, false);
  const observedRequest = requestFor(prompt);
  assert.equal(observedRequest.root, manager.getSessionId());
  assert.equal(observedRequest.parent, manager.getSessionId());
  const nativeContext = JSON.stringify(observedRequest.context);
  assert.equal(nativeContext.split(JSON.stringify(prompt).slice(1, -1)).length, 2);
  assert.match(nativeContext, /NATIVE_PROJECT_INSTRUCTION_4289/);
  assert.doesNotMatch(nativeContext, /OBSOLETE_PROFILE_BODY|<subagent_role>|<task>/);
  fs.writeFileSync(
    seedFile,
    JSON.stringify({
      runId,
      sessionFile: manager.getSessionFile(),
      sessionId: manager.getSessionId(),
      pid: process.pid,
      childPid: observedRequest.pid,
    }),
  );
  if (phase !== "seed") {
    // Inspection observes held work without waiting for, waking or interrupting it.
    const held = await call("agent_runs", { action: "inspect", id: runId }, "inspect-held");
    assert.equal(held.isError, false, JSON.stringify(held));
    assert.equal(runDetails(held).status, "running");
    assert.equal(runDetails(held).completed, false);
    assert.equal(runDetails(held).process?.live, true);
    assert.equal(
      fs.existsSync(path.join(runDir(currentRunId(runId)), "stop-acknowledged.json")),
      false,
    );
    assert.equal(requests().filter((request) => request.prompt === prompt).length, 1);
    faux.setResponses([fauxAssistantMessage("NOTIFICATION_PROCESSED")]);
    fs.writeFileSync(path.join(root, "release-first"), "release");
    await until(() => notices().length === 1, "actual native completion publishes");
    await session.waitForIdle();
    assert.match(
      noticeContent(),
      /: completed\. \[\d+ turns?, \d+ compactions?, \$\d+\.\d{2}\] For review\.\nCHILD_LITERAL_RESULT:HOLD:first/,
    );
    assert.equal(resultEntries("launch-original").length, 1);
    assert.equal(session.getSessionStats().cost, 0);
    // Inspection scans completions before rendering; a duplicate would steer this turn.
    const inspection = await call(
      "agent_runs",
      { action: "inspect", id: runId },
      "inspect-complete",
    );
    assert.equal(
      runDetails(inspection).process?.live,
      true,
      "idle actor stays messageable while main attached",
    );
    assert.equal(runDetails(inspection).nativeReceipt, notices()[0]?.id);
    assert.equal(notices().length, 1, "a later completion scan publishes no duplicate");
    const owned = path.dirname(runDir(currentRunId(runId)));
    const effects = () =>
      JSON.stringify({
        runs: fs.readdirSync(owned).sort(),
        commands: fs.readdirSync(path.join(runDir(currentRunId(runId)), "commands")).sort(),
        requests: requests().length,
        notices: notices().length,
      });
    const before = effects();
    const model = "single-agent-fixture/literal-model";
    /** @type {[string, import("@earendil-works/pi-ai").JsonObject][]} */
    const retiredCalls = [
      ["delegate", { prompt: "RETIRED_BLOCKING_LAUNCH", model, async: false }],
      ["delegate", { prompt: "RETIRED_ASYNC_FLAG", model, async: true }],
      ["agent_runs", { action: "wait", id: runId }],
      ["agent_runs", { action: "continue", id: runId, prompt: "RETIRED_WAIT", async: false }],
    ];
    for (const [index, [tool, args]] of retiredCalls.entries()) {
      const rejected = await call(tool, args, `retired-blocking-${index}`);
      assert.equal(rejected.isError, true, JSON.stringify(rejected));
      assert.match(contentText(rejected), new RegExp(`^Validation failed for tool "${tool}"`));
      assert.equal(effects(), before, "native validation rejects retired input before effects");
    }
  }
}

/** @param {Fixture} fixture */
export async function crashReceipt(fixture) {
  const { faux, fauxAssistantMessage } = fixture;
  faux.setResponses([fauxAssistantMessage("RECOVERY_NOTIFICATION")]);
  await until(() => false, "must die at actual native append boundary");
}

/** @param {Fixture} fixture */
export async function reopenReceipt(fixture) {
  const {
    call,
    faux,
    fauxAssistantMessage,
    noticeContent,
    notices,
    phase,
    requests,
    resultEntries,
    runDetails,
    seed,
    session,
  } = fixture;
  const runId = seed?.runId;
  assert.notEqual(process.pid, seed?.pid);
  faux.setResponses([fauxAssistantMessage("RECOVERY_NOTIFICATION")]);
  await until(() => notices().length === 1, "fresh native parent receives canonical completion");
  await session.waitForIdle();
  assert.equal(resultEntries("launch-original").length, 1);
  assert.match(noticeContent(), /: stopped\./);
  const inspection = await call(
    "agent_runs",
    { action: "inspect", id: currentRunId(runId) },
    `inspect-${phase}`,
  );
  assert.equal(runDetails(inspection).completed, true);
  assert.equal(runDetails(inspection).nativeReceipt, notices()[0]?.id);
  assert.equal(
    requests().filter((request) => request.prompt?.startsWith("HOLD:first") === true).length,
    1,
  );
}

/** @param {Fixture} fixture */
export async function foreignOwner(fixture) {
  const { call, manager, notices, phase, runsDetails, seed } = fixture;
  assert.notEqual(manager.getSessionId(), seed?.sessionId);
  const listed = await call("agent_runs", { action: "list" }, "foreign-list");
  assert.deepEqual(runsDetails(listed).runs, []);
  const denied = await call(
    "agent_runs",
    { action: "inspect", id: seed?.runId ?? "" },
    "foreign-inspect",
  );
  assert.equal(denied.isError, true);
  assert.equal(notices().length, phase === "fork-owner" ? 1 : 0);
}

/** @param {Fixture} fixture */
export async function receiptMutation(fixture) {
  const {
    call,
    faux,
    fauxAssistantMessage,
    manager,
    notices,
    requests,
    runDetails,
    session,
    settled,
  } = fixture;
  const completed = await settled(
    await call(
      "delegate",
      {
        prompt: "RECEIPT_MUTATION_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "mutation-owned-wait",
    ),
  );
  assert.equal(completed.isError, false, JSON.stringify(completed));
  const runId = runDetails(completed).id;
  assert.equal(notices().length, 1, "the canonical completion notice is the receipt");
  const file = manager.getSessionFile() ?? "";
  const stat = fs.statSync(file);
  const before = fs.readFileSync(file, "utf8");
  const lines = before.trimEnd().split("\n").map(parseJournalLine);
  const physicalNotice = lines.find(
    (entry) =>
      entry.type === "custom_message" && isRecord(entry.details) && entry.details["id"] === runId,
  );
  assert.ok(physicalNotice !== undefined, "expected the mutated physical receipt");
  const validatedNotice = parseValidated(CompletionNoticeSchema, physicalNotice);
  assert.equal(validatedNotice.details.completed, true);
  validatedNotice.details.owner = "0".repeat(manager.getSessionId().length);
  const changed = lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(before));
  fs.writeFileSync(file, changed);
  fs.utimesSync(file, stat.atime, stat.mtime);
  faux.setResponses([fauxAssistantMessage("MUTATED_RECEIPT_FALLBACK_CONSUMED")]);
  const raw = session.agent.state.tools.find((tool) => tool.name === "agent_runs");
  assert.ok(raw !== undefined, "expected the agent_runs tool");
  const inspected = await raw.execute(
    "mutation-scan",
    { action: "inspect", id: runId },
    new AbortController().signal,
  );
  assert.equal(
    runDetails(inspected).nativeReceipt,
    null,
    "same-size edited foreign physical receipt overrides stale manager entries",
  );
  await until(
    () => notices().length === 2,
    "processed scan publishes exactly one genuine fallback",
  );
  await session.waitForIdle();
  const reconciled = await raw.execute(
    "mutation-reconcile",
    { action: "inspect", id: runId },
    new AbortController().signal,
  );
  assert.equal(runDetails(reconciled).nativeReceipt, notices()[1]?.id);
  assert.equal(
    requests().filter((request) => request.prompt === "RECEIPT_MUTATION_LITERAL").length,
    1,
  );
}
