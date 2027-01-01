import { watchArmed } from "../single-agent-watch-hints.mjs";
import {
  contentText,
  isAssistantEntry,
  isCustomMessageEntry,
  isToolResultEntry,
} from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  CompletionNoticeSchema,
  PhysicalEntrySchema,
  ReadySchema,
  ResultEnvelopeSchema,
  ResultSchema,
  UsageResultSchema,
  currentRunId,
  parseValidated,
  readValidated,
  usageDetails,
} from "./records.mjs";
import { telemetrySchema } from "../../../src/agent/contracts.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

// Exact usage the child provider fixture stamps on every native assistant turn.
const childTurnUsage = {
  input: 3,
  output: 5,
  cacheRead: 13,
  cacheWrite: 1,
  totalTokens: 22,
  reasoning: 2,
  cacheWrite1h: 1,
  cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
};

/** @param {Fixture} fixture */
export async function accountingLf(fixture) {
  const { LaunchSchema, call, requests, runDetails, runDir, runsDetails, session, settled } =
    fixture;
  const launched = await call(
    "delegate",
    {
      prompt: "DELAYED_LF_LITERAL",
      model: "single-agent-fixture/literal-model",
    },
    "delayed-lf-launch",
  );
  const runId = runDetails(launched).id;
  const runDirectory = runDir(currentRunId(runId));
  await until(
    () => fs.existsSync(path.join(runDirectory, "result.json")),
    "native successful result with withheld terminal LF",
  );
  const source = readValidated(LaunchSchema, path.join(runDirectory, "launch.json")).sessionFile;
  assert.notEqual(fs.readFileSync(source).at(-1), 10);
  const pending = readValidated(ResultSchema, path.join(runDirectory, "result.json"));
  assert.equal(pending.status, "completed");
  assert.equal(pending.terminalEntryId, undefined);
  assert.equal(pending.contributions, undefined);
  assert.match(pending.accountingError ?? "", /LF-published/);
  const incomplete = await settled(runId);
  assert.equal(incomplete.isError, false);
  assert.equal(
    runDetails(incomplete).output?.text ?? "",
    "CHILD_LITERAL_RESULT:DELAYED_LF_LITERAL",
  );
  assert.equal(session.getSessionStats().cost, 0);
  const resultFile = path.join(runDirectory, "result.json");
  const pendingBytes = fs.readFileSync(resultFile);
  const open = mock.method(fs, "openSync");
  const usageReads = () =>
    open.mock.calls.filter(
      (record) => record.arguments[0] === source && record.arguments[1] === "r",
    ).length;
  syncBuiltinESMExports();
  try {
    // List while the journal still withholds its LF. Listing waits on live-actor `ps` checks,
    // and once the LF lands the completion owner may legitimately repair billing meanwhile.
    // Any inventory read of the journal still counts here, LF or not.
    const raw = session.agent.state.tools.find((tool) => tool.name === "agent_runs");
    assert.ok(raw !== undefined, "expected the agent_runs tool");
    const listed = await raw.execute(
      "pending-accounting-list",
      { action: "list" },
      new AbortController().signal,
    );
    assert.notEqual(listed.isError, true);
    const metadata = runsDetails(listed).runs.find((run) => run.id === runId);
    assert.ok(metadata !== undefined, "expected the run metadata");
    assert.equal(metadata.status, "completed");
    assert.equal("output" in metadata, false);
    assert.deepEqual(
      fs.readFileSync(resultFile),
      pendingBytes,
      "native metadata inventory cannot repair pending accounting",
    );
    assert.equal(usageReads(), 0, "metadata-only reads never open the child usage journal");
    fs.appendFileSync(source, "\n");
    const inspected = await raw.execute(
      "pending-accounting-inspect",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
    assert.equal(runDetails(inspected).result?.accountingPending, undefined);
    assert.ok(usageReads() > 0, "explicit native inspection still reads and repairs accounting");
    assert.notDeepEqual(fs.readFileSync(resultFile), pendingBytes);
    assert.equal(session.getSessionStats().cost, 0, "inspection is not finalized collection");
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
  const repaired = await call("agent_runs", { action: "inspect", id: runId }, "repaired-usage");
  assert.equal(repaired.isError, false);
  assert.equal(runDetails(repaired).result?.accountingError, undefined);
  assert.equal(runDetails(repaired).result?.accountingPending, undefined);
  assert.equal(
    runDetails(repaired).result?.terminalEntryId,
    pending.accountingPending?.terminalCandidate,
  );
  assert.deepEqual(
    runDetails(repaired).result?.contributions?.map((part) => part.usage),
    [childTurnUsage],
    "repaired accounting records the one terminal native turn exactly once",
  );
  assert.equal(repaired.usage, undefined, "child usage is never charged to the parent");
  assert.equal(session.getSessionStats().cost, 0);
  assert.equal(requests().filter((request) => request.prompt === "DELAYED_LF_LITERAL").length, 1);
}

/** @param {Fixture} fixture */
export async function reopenUsage(fixture) {
  const { call, manager, runDetails, sdk, seed, session } = fixture;
  assert.equal(session.getSessionStats().cost, 0, "reload does not charge child usage");
  const repeated = await call(
    "agent_runs",
    { action: "inspect", id: seed?.runId ?? "" },
    "reopened",
  );
  assert.equal(repeated.usage, undefined);
  assert.deepEqual(runDetails(repeated).result?.contributions, seed?.contributions);
  assert.equal(session.getSessionStats().cost, 0);
  const charged = sdk.SessionManager.open(manager.getSessionFile() ?? "")
    .getEntries()
    .filter(isToolResultEntry)
    .filter((entry) => entry.message.usage !== undefined);
  assert.deepEqual(charged, [], "no physical parent tool result carries child usage");
}

/** @param {Fixture} fixture */
export async function usage(fixture) {
  const {
    call,
    completionNotice,
    faux,
    fauxAssistantMessage,
    firstRequest,
    journalReads,
    manager,
    notices,
    requestFor,
    resultEntries,
    root,
    runDetails,
    runDir,
    runsDetails,
    sdk,
    seedFile,
    session,
    settled,
    toolEnds,
  } = fixture;
  const receipt = await call(
    "delegate",
    { prompt: "USAGE_LITERAL", model: "single-agent-fixture/literal-model" },
    "usage-launch",
  );
  const runId = runDetails(receipt).id;
  await verifyLiveUsage();
  async function verifyLiveUsage() {
    const childFile = runDetails(receipt).sessionFile;
    assert.ok(childFile !== undefined, "the launch points to the native child journal");
    const toolStarted = path.join(root, "usage-tool-started");
    await until(() => fs.existsSync(toolStarted), "the first tool is held");
    const entries = sdk.SessionManager.open(childFile).getEntries();
    assert.equal(entries.filter(isAssistantEntry).length, 1);
    assert.equal(entries.filter(isToolResultEntry).length, 0);
    assert.ok(
      watchArmed(root, requestFor("USAGE_LITERAL").pid, path.dirname(childFile), childFile),
      "the child actually armed the muted watch for its native journal",
    );
    const liveTelemetry = { turns: 1, compactions: 0, costUsd: 0.25 };
    const liveList = await call("agent_runs", { action: "list" }, "usage-live-list");
    const liveInspect = await call(
      "agent_runs",
      { action: "inspect", id: runId },
      "usage-live-inspect",
    );
    assert.equal(runDetails(liveInspect).completed, false);
    assert.deepEqual(runDetails(liveInspect).telemetry, liveTelemetry);
    assert.deepEqual(
      runsDetails(liveList).runs.find((run) => run.id === runId)?.telemetry,
      liveTelemetry,
    );
    assert.match(contentText(liveList), /1t \$0\.25/);
    assert.match(contentText(liveInspect), /1 turn, 0 compactions, \$0\.25/);
    assert.deepEqual(
      readValidated(telemetrySchema, toolStarted),
      liveTelemetry,
      "the first tool sees the published assistant usage before yielding",
    );
  }
  fs.writeFileSync(path.join(root, "release-usage"), "");
  const first = await settled(receipt, "background child completion is physically published");
  assert.equal(notices().length, 1);
  assert.equal(session.getSessionStats().cost, 0, "a completion notice is not a parent charge");
  const contributions = usageDetails(first).result.contributions;
  assert.deepEqual(
    contributions.map((part) => [
      part.id.startsWith(`${usageDetails(first).sessionId}:`),
      part.usage,
    ]),
    Array.from({ length: 35 }, () => [true, childTurnUsage]),
    "all 35 real native turns are recorded with exact optional counters",
  );
  const nativeTurns = sdk.SessionManager.open(usageDetails(first).sessionFile)
    .getEntries()
    .filter(isAssistantEntry);
  assert.deepEqual(
    contributions.map((part) => part.id),
    nativeTurns.map((entry) => `${usageDetails(first).sessionId}:${entry.id}`),
  );
  const canonicalFile = path.join(runDir(currentRunId(runId)), "result.json");
  const stored = readValidated(UsageResultSchema, canonicalFile);
  assert.deepEqual(stored, usageDetails(first).result);
  const finalTelemetry = { turns: 35, compactions: 0, costUsd: 8.75 };
  assert.deepEqual(runDetails(first).telemetry, finalTelemetry);
  assert.match(contentText(first), /35 turns, 0 compactions, \$8\.75/);
  const finalList = await call("agent_runs", { action: "list" }, "usage-settled-list");
  assert.deepEqual(
    runsDetails(finalList).runs.find((run) => run.id === runId)?.telemetry,
    finalTelemetry,
  );
  assert.match(contentText(finalList), /35t \$8\.75/);
  const usageNotice = sdk.SessionManager.open(manager.getSessionFile() ?? "")
    .getEntries()
    .filter(isCustomMessageEntry)
    .find((entry) => entry.customType === "agent-completion");
  assert.ok(usageNotice !== undefined, "expected the usage notice");
  assert.match(completionNotice(runId), /35 turns, 0 compactions, \$8\.75/);
  const noticeResult = parseValidated(CompletionNoticeSchema, usageNotice).details.result;
  assert.ok(noticeResult !== undefined, "expected completion result metadata");
  assert.equal(
    Object.hasOwn(noticeResult, "contributions"),
    false,
    "the parent journal does not store per-entry contributions in the completion notice",
  );
  const { contributions: _contributions, ...noticeMetadata } = stored;
  assert.deepEqual(
    noticeResult,
    noticeMetadata,
    "the notice preserves the remaining canonical result metadata",
  );
  const extended = {
    ...stored,
    diagnostics: { turns: Array(35).fill("PRIVATE_ACCOUNTING_DIAGNOSTIC") },
  };
  fs.writeFileSync(canonicalFile, JSON.stringify(extended));
  const canonical = fs.readFileSync(canonicalFile);
  for (const state of ["live", "exited"]) {
    const stopId = `usage-stop-${state}`;
    /** @type {{ content: unknown } | undefined} */
    let downstream;
    // The second Stop observes the first Stop's published process exit.
    const stopped = await call("agent_runs", { action: "stop", id: runId }, stopId, (context) => {
      downstream = structuredClone(
        context.messages.findLast(
          (message) => message.role === "toolResult" && message.toolCallId === stopId,
        ),
      );
      return fauxAssistantMessage("COMPACT_STOP_CONSUMED");
    });
    const fullText = JSON.stringify(stopped.details, null, 2);
    const text = stopped.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    console.log(
      JSON.stringify({
        projection: "stop",
        state,
        contributions: contributions.length,
        beforeCharacters: fullText.length,
        afterCharacters: text.length,
      }),
    );
    assert.deepEqual(
      parseValidated(ResultEnvelopeSchema, text).result,
      {
        id: runId,
        owner: manager.getSessionId(),
        status: "completed",
        endedAt: stored.endedAt,
        terminalEntryId: nativeTurns.at(-1)?.id,
      },
      "receipt text selects execution metadata, not per-turn or unknown saved diagnostics",
    );
    assert.doesNotMatch(text, /contributions|PRIVATE_ACCOUNTING_DIAGNOSTIC/);
    assert.ok(downstream !== undefined, "expected the downstream context");
    assert.deepEqual(
      downstream.content,
      stopped.content,
      "the actual downstream provider context consumes the compact text",
    );
    assert.deepEqual(
      runDetails(stopped).result,
      extended,
      "tool details keep full accounting and unknown saved diagnostics",
    );
    assert.deepEqual(
      fs.readFileSync(canonicalFile),
      canonical,
      "stop text projection never rewrites canonical accounting",
    );
    assert.equal(runDetails(stopped).status, "completed");
    assert.equal(runDetails(stopped).completed, true);
    assert.equal(runDetails(stopped).stopAcknowledged, false);
    assert.equal(runDetails(stopped).process?.exitKnown, state === "exited");
    assert.equal(typeof runDetails(stopped).stopRequest, state === "live" ? "string" : "undefined");
    assert.match(
      runDetails(stopped).note ?? "",
      state === "live"
        ? /Stop requested; neither native admission nor process exit is implied/
        : /No matching live actor or owned shell/,
    );
    const emitted = toolEnds.find((event) => event.toolCallId === stopId);
    assert.ok(
      emitted !== undefined && emitted.result !== undefined,
      "expected the emitted stop event",
    );
    assert.deepEqual(emitted.result.details, stopped.details);
    const persistedEntry = sdk.SessionManager.open(manager.getSessionFile() ?? "")
      .getEntries()
      .filter(isToolResultEntry)
      .find((entry) => entry.message.toolCallId === stopId);
    assert.ok(persistedEntry !== undefined, "expected the persisted stop receipt");
    const persisted = persistedEntry.message;
    assert.deepEqual(persisted.content, stopped.content);
    assert.deepEqual(persisted.details, JSON.parse(JSON.stringify(stopped.details)));
    if (state === "live") {
      // Exit publication must precede the next registered Stop.
      await until(
        () =>
          fs.existsSync(
            path.join(
              runDir(currentRunId(runId)),
              "exit-" +
                readValidated(ReadySchema, path.join(runDir(currentRunId(runId)), "ready.json"))
                  .token +
                ".json",
            ),
          ),
        "the completed actor publishes actual process exit before a repeated stop",
      );
    }
  }
  faux.setResponses([
    fauxAssistantMessage(
      ["concurrent-one", "concurrent-two"].map((id) => ({
        type: "toolCall",
        id,
        name: "agent_runs",
        arguments: { action: "inspect", id: runId },
      })),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("CONCURRENT_INSPECTIONS_FINISHED"),
  ]);
  await session.prompt("Observe the same child through concurrent native calls");
  for (const id of ["concurrent-one", "concurrent-two"]) {
    const [observedEntry] = resultEntries(id);
    assert.ok(observedEntry !== undefined, `expected the tool result for ${id}`);
    const observed = observedEntry.message;
    assert.equal(observed.usage, undefined);
    assert.deepEqual(usageDetails(observed).result.contributions, contributions);
  }
  assert.equal(notices().length, 1, "duplicate observation publishes no second completion");
  assert.equal(session.getSessionStats().cost, 0);
  const next = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: runId, prompt: "USAGE_CONTINUATION_LITERAL" },
      "usage-continuation",
    ),
  );
  assert.equal(usageDetails(next).sessionFile, usageDetails(first).sessionFile);
  const later = usageDetails(next).result.contributions;
  assert.deepEqual(
    later.map((part) => part.usage),
    [childTurnUsage],
    "continuation records only newly published direct-child native entries",
  );
  assert.equal(
    later.some((part) => contributions.some((prior) => prior.id === part.id)),
    false,
  );
  assert.equal(session.getSessionStats().cost, 0);
  const coldReads = journalReads().filter((read) => read.file === usageDetails(first).sessionFile);
  const previousSnapshot = path.join(runDir(runDetails(next).id), "telemetry.json");
  const previousWrite = fs.statSync(previousSnapshot, { bigint: true }).mtimeNs;
  const warm = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: runDetails(next).id, prompt: "USAGE_WARM_LITERAL" },
      "usage-warm-continuation",
    ),
  );
  const actor = requestFor("USAGE_CONTINUATION_LITERAL").pid;
  assert.equal(
    fs.statSync(previousSnapshot, { bigint: true }).mtimeNs,
    previousWrite,
    "a resident successor must not update its predecessor's telemetry",
  );
  assert.equal(
    requestFor("USAGE_WARM_LITERAL").pid,
    actor,
    "the second continuation runs in the resident continuation actor",
  );
  const journal = fs.readFileSync(runDetails(first).sessionFile ?? "");
  let lineEnd = 0;
  const published = journal
    .toString("utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => {
      lineEnd += Buffer.byteLength(line) + 1;
      return { entry: parseValidated(PhysicalEntrySchema, line), end: lineEnd };
    });
  assert.equal(lineEnd, journal.length, "every native record is LF-published");
  const boundary = published.find(
    ({ entry }) => entry.id === runDetails(next).result?.terminalEntryId,
  )?.end;
  const appended = published.filter(({ end }) => end > (boundary ?? 0)).map(({ entry }) => entry);
  assert.equal(appended.at(-1)?.id, runDetails(warm).result?.terminalEntryId);
  assert.deepEqual(
    usageDetails(warm).result.contributions.map((part) => [part.id, part.usage]),
    appended
      .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
      .map((entry) => {
        assert.ok(entry.id !== undefined, "expected a published assistant entry id");
        return [`${runDetails(first).sessionId}:${entry.id}`, childTurnUsage];
      }),
    "the resident continuation records exactly its appended native turns",
  );
  const warmReads = journalReads().slice(coldReads.length);
  const bytes = (/** @type {ReturnType<typeof journalReads>} */ reads) =>
    reads.filter((read) => read.pid === actor).reduce((sum, read) => sum + read.count, 0);
  console.log(
    JSON.stringify({
      projection: "child journal reads",
      journalBytes: journal.length,
      coldContinuationActor: bytes(coldReads),
      residentContinuation: bytes(warmReads),
    }),
  );
  assert.deepEqual(
    {
      readers: [...new Set(warmReads.map((read) => read.pid))],
      from: Math.min(...warmReads.map((read) => read.position ?? 0)),
      bytes: bytes(warmReads),
    },
    { readers: [actor], from: boundary ?? 0, bytes: journal.length - (boundary ?? 0) },
    "the resident actor reads only the journal records its run appended",
  );
  fs.writeFileSync(
    seedFile,
    JSON.stringify({
      runId: runDetails(next).id,
      contributions: later,
      sessionFile: manager.getSessionFile(),
      sessionId: manager.getSessionId(),
      childPid: firstRequest().pid,
      pid: process.pid,
    }),
  );
}
