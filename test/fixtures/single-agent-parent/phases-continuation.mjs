import { hasErrorCode } from "../../../src/shared/unknown.ts";
import { isAssistantEntry, isToolResultEntry } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  ActorIdentitySchema,
  AdmissionSchema,
  CommandRecordSchema,
  ExitOutcomeSchema,
  NestedResultSchema,
  ResultSchema,
  SuccessorSchema,
  isCompletionIdentity,
  parseValidated,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function cancellation(fixture) {
  const {
    call,
    completionNotice,
    faux,
    fauxAssistantMessage,
    getAgentAPI,
    manager,
    notices,
    requests,
    resultEntries,
    root,
    runDetails,
    runDir,
    runsTool,
    session,
    settled,
  } = fixture;
  const model = "single-agent-fixture/literal-model";
  const launched = await call("delegate", { prompt: "HOLD:existing", model }, "existing-launch");
  const id = runDetails(launched).id;
  await until(
    () => requests().some((request) => request.prompt === "HOLD:existing"),
    "existing native producer is really running",
  );
  const abortable = async (
    /** @type {unknown} */ _context,
    /** @type {{ signal?: AbortSignal } | undefined} */ options,
  ) => {
    await until(() => options?.signal?.aborted === true, "parent abort reaches its provider");
    return fauxAssistantMessage("PARENT_ABORTED", { stopReason: "aborted" });
  };
  faux.setResponses([abortable]);
  const callsBefore = faux.state.callCount;
  const parentTurn = session.prompt("Parent works while the child is held");
  await until(() => faux.state.callCount > callsBefore, "parent provider request is active");
  await session.abort();
  await parentTurn;
  assert.equal(manager.getBranch().findLast(isAssistantEntry)?.message.stopReason, "aborted");
  await session.reload();
  const signal = new AbortController().signal;
  const live = await runsTool().execute("existing-still-live", { action: "inspect", id }, signal);
  assert.equal(runDetails(live).process?.live, true);
  assert.equal(runDetails(live).completed, false);
  assert.equal(
    fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")),
    false,
    "aborting a parent turn never stops asynchronous child work",
  );
  const api = getAgentAPI();
  assert.ok(api !== undefined);
  /** @type {unknown[]} */
  const activity = [];
  const unsubscribe = api.events.on("pi-subagents:children-active", (active) =>
    activity.push(active),
  );
  let resumedRequest = "";
  faux.setResponses([
    (context) => {
      resumedRequest = JSON.stringify(context.messages);
      return fauxAssistantMessage("PARENT_RESUMED");
    },
  ]);
  const stoppedCalls = faux.state.callCount;
  try {
    await until(() => activity.includes(true), "replacement coordinator polls the live child");
    fs.writeFileSync(path.join(root, "release-existing"), "release");
    await until(() => activity.includes(false), "replacement coordinator observes child exit");
    await session.waitForIdle();
    assert.equal(
      readValidated(ResultSchema, path.join(runDir(id), "result.json")).status,
      "completed",
    );
    assert.equal(
      faux.state.callCount,
      stoppedCalls,
      "child completion cannot wake a stopped parent",
    );
    assert.equal(notices().length, 0, "no child report was published before new input");
  } finally {
    unsubscribe();
  }
  await session.prompt("Resume after Stop");
  const completed = await settled(id);
  assert.equal(faux.state.callCount, stoppedCalls + 1);
  assert.ok(resumedRequest.includes("Resume after Stop"));
  assert.equal(resumedRequest.split(`Agent run ${id}: completed.`).length - 1, 1);
  assert.equal(notices().length, 1);
  assert.equal(runDetails(completed).output?.text ?? "", "CHILD_LITERAL_RESULT:HOLD:existing");
  faux.setResponses([
    fauxAssistantMessage(
      [
        {
          type: "toolCall",
          id: "continuation-before-abort",
          name: "agent_runs",
          arguments: { action: "continue", id, prompt: "HOLD:foreground" },
        },
      ],
      { stopReason: "toolUse" },
    ),
    abortable,
  ]);
  const continued = session.prompt("Continue the child, then get interrupted");
  await until(
    () => requests().some((r) => r.prompt === "HOLD:foreground"),
    "new continuation really starts",
  );
  await until(() => resultEntries("continuation-before-abort").length === 1, "receipt published");
  await session.abort();
  await continued;
  const successor = readValidated(SuccessorSchema, path.join(runDir(id), "successor.json")).id;
  const [continuationEntry] = resultEntries("continuation-before-abort");
  assert.ok(continuationEntry !== undefined, "expected the continuation receipt");
  assert.equal(
    isCompletionIdentity(continuationEntry.message.details)
      ? continuationEntry.message.details.id
      : undefined,
    successor,
  );
  const running = await runsTool().execute(
    "successor-live",
    { action: "inspect", id: successor },
    signal,
  );
  assert.equal(
    runDetails(running).status,
    "running",
    "parent abort leaves the continuation running",
  );
  const stop = await call("agent_runs", { action: "stop", id: successor }, "explicit-stop");
  assert.equal(runDetails(stop).stopAcknowledged, false);
  const stopped = await settled(successor, "explicit Stop publishes the actual native outcome");
  assert.equal(runDetails(stopped).result?.status, "stopped");
  assert.match(completionNotice(successor), /: stopped\./);
  assert.equal(fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")), true);
  assert.equal(
    readValidated(ResultSchema, path.join(runDir(id), "result.json")).status,
    "completed",
  );
  assert.equal(requests().filter((request) => request.prompt === "HOLD:existing").length, 1);
}

/** @param {Fixture} fixture */
export async function dispose(fixture) {
  const { call, requestFor, requests, runDetails, runDir, runtime, session } = fixture;
  const launched = await call(
    "delegate",
    {
      prompt: "HOLD:foreground",
      model: "single-agent-fixture/literal-model",
    },
    "detach-launch",
  );
  const id = runDetails(launched).id;
  await until(
    () => requests().some((r) => r.prompt === "HOLD:foreground"),
    "held child actual readiness",
  );
  await session.reload();
  const reloaded = await call(
    "agent_runs",
    { action: "inspect", id },
    "reload-keeps-live-parent-child",
  );
  assert.equal(runDetails(reloaded).process?.live, true);
  assert.equal(runDetails(reloaded).completed, false, "reload is not parent termination");
  await runtime.dispose();
  await until(
    () => fs.existsSync(path.join(runDir(id), "result.json")),
    "parent shutdown stops the held child without releasing its work",
  );
  assert.equal(readValidated(ResultSchema, path.join(runDir(id), "result.json")).status, "stopped");
  assert.equal(fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")), true);
  const child = requestFor("HOLD:foreground");
  const actor = readActorIdentity(runDir(id));
  assert.equal(actor.pid, child.pid, "the held child belongs to the disposed actor");
  const exit = readValidated(ExitOutcomeSchema, path.join(runDir(id), `exit-${actor.token}.json`));
  assert.deepEqual(
    [exit.code, exit.signal],
    [0, null],
    "parent shutdown joins the actor's native exit receipt",
  );
  assert.throws(
    () => process.kill(child.pid, 0),
    { code: "ESRCH" },
    "parent shutdown joins actual child process exit",
  );
}

/** @param {Fixture} fixture */
export async function generation(fixture) {
  const {
    call,
    childRegistered,
    firstRequest,
    lastRequest,
    phase,
    requests,
    root,
    runDetails,
    runDir,
    settled,
  } = fixture;
  const originalTimeout = globalThis.setTimeout;
  if (phase === "generation") {
    /**
     * @template {unknown[]} Args
     * @param {(...args: Args) => void} callback
     * @param {Parameters<typeof setTimeout>[1]} ms
     * @param {Args} args
     */
    const patchedTimeout = (callback, ms, ...args) =>
      originalTimeout(() => {
        callback(...args);
        if (ms === 5000) {
          fs.writeFileSync(path.join(root, "escalation-processed"), "done");
        }
      }, ms);
    mock.method(globalThis, "setTimeout", patchedTimeout);
  }
  const first = await call(
    "delegate",
    { prompt: "HOLD:boundary", model: "single-agent-fixture/literal-model" },
    "boundary-launch",
  );
  const id = runDetails(first).id;
  await until(() => requests().some((r) => r.prompt === "HOLD:boundary"), "old turn starts");
  /** @type {import("@earendil-works/pi-ai").ToolResultMessage | import("@earendil-works/pi-agent-core").AgentToolResult<unknown> | undefined} */
  let stopped;
  if (phase === "generation") {
    const oldPid = firstRequest().pid;
    const oldActor = readValidated(
      ActorIdentitySchema,
      path.join(runDir(id), "actor.lock/process.json"),
    );
    // Intercom shutdown joins the actor's bounded broker startup connect before the
    // 5000 ms Stop escalation ceiling. Graceful exit is the contract once it registered.
    await childRegistered(id);
    const link = fs.linkSync;
    /** @type {{ file: string, destination: string } | undefined} */
    let heldStop;
    fs.linkSync = (source, destination) => {
      if (
        path.dirname(String(destination)) === path.join(runDir(id), "commands") &&
        readValidated(CommandRecordSchema, String(source)).action === "stop"
      ) {
        assert.equal(heldStop, undefined, "one actual Stop publication is held");
        const unpublished = {
          file: path.join(runDir(id), "unpublished-stop.json"),
          destination: String(destination),
        };
        heldStop = unpublished;
        fs.renameSync(source, unpublished.file);
        return;
      }
      link(source, destination);
    };
    syncBuiltinESMExports();
    try {
      stopped = await call("agent_runs", { action: "stop", id }, "stop-old-generation");
    } finally {
      fs.linkSync = link;
      syncBuiltinESMExports();
    }
    assert.ok(heldStop !== undefined, "the registered tool produced a real durable Stop record");
    assert.equal(fs.existsSync(heldStop.file), true, "original Stop bytes remain on disk");
    assert.equal(
      fs.existsSync(heldStop.destination),
      false,
      "Stop is not yet visible to the command reader",
    );
    const heldBytes = fs.readFileSync(heldStop.file);
    await until(() => fs.existsSync(path.join(runDir(id), "result.json")), "old stop settles");
    await until(() => {
      try {
        process.kill(oldPid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "old actor actually exits before replacement");
    assert.ok(stopped !== undefined, "expected the stopped receipt");
    assert.equal(
      fs.existsSync(
        path.join(runDir(id), "admissions", `${runDetails(stopped).stopRequest ?? ""}.json`),
      ),
      false,
      "observed old actor exit establishes that it cannot admit the held Stop",
    );
    assert.equal(
      heldStop.destination,
      path.join(runDir(id), "commands", `${runDetails(stopped).stopRequest ?? ""}.json`),
    );
    // Publish the exact tool-produced record only after the predecessor cannot read it.
    fs.renameSync(heldStop.file, heldStop.destination);
    assert.deepEqual(fs.readFileSync(heldStop.destination), heldBytes);
    assert.equal(
      readValidated(
        CommandRecordSchema,
        path.join(runDir(id), "commands", `${runDetails(stopped).stopRequest ?? ""}.json`),
      ).actorToken,
      oldActor.token,
      "Stop is bound to the verified actor generation",
    );
    await until(
      () => fs.existsSync(path.join(runDir(id), `exit-${oldActor.token}.json`)),
      "launcher publishes the old actor's actual exit event",
    );
    const exited = await call("agent_runs", { action: "inspect", id }, "old-exit-inspect");
    assert.equal(runDetails(exited).process?.live, false);
    assert.equal(runDetails(exited).process?.exitKnown, true);
    assert.equal(runDetails(exited).process?.exit?.code, 0);
    assert.ok(
      exited.content.some(
        (block) =>
          block.type === "text" &&
          block.text.includes("Process exit observed: code 0, signal none."),
      ),
      "model sees the observed process exit rather than inferring it from completion",
    );
  } else {
    await rejectStaleGuidance();
  }
  async function rejectStaleGuidance() {
    const link = fs.linkSync;
    fs.linkSync = (source, destination) => {
      if (
        String(destination).includes("/commands/") &&
        readValidated(CommandRecordSchema, String(source)).action === "steer"
      ) {
        fs.writeFileSync(path.join(root, "release-boundary"), "release");
        const waited = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
            import fs from 'node:fs';
            const file = ${JSON.stringify(path.join(runDir(id), "result.json"))};
            const end = Date.now() + 10000;
            while (!fs.existsSync(file) && Date.now() < end) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
            if (!fs.existsSync(file)) process.exit(1);
          `,
          ],
          { encoding: "utf8", timeout: 12000 },
        );
        assert.equal(waited.status, 0, waited.stderr);
        fs.linkSync = link;
        syncBuiltinESMExports();
      }
      link(source, destination);
    };
    syncBuiltinESMExports();
    const queued = await call(
      "agent_runs",
      { action: "continue", id, prompt: "LATE_MUST_NOT_START" },
      "late-boundary",
    );
    assert.equal(queued.isError, false, JSON.stringify(queued));
    assert.equal(runDetails(queued).receipt, "guidance", "late guidance is only a queue receipt");
    await settled(queued);
    const admission = path.join(
      runDir(id),
      "admissions",
      `${runDetails(queued).command ?? ""}.json`,
    );
    await until(() => fs.existsSync(admission), "live actor publishes its admission decision");
    assert.equal(
      requests().some((r) => r.prompt === "LATE_MUST_NOT_START"),
      false,
    );
    const inspected = await call("agent_runs", { action: "inspect", id }, "stale-admission");
    assert.equal(runDetails(inspected).guidance?.at(-1)?.state, "stale");
    const text = inspected.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    assert.ok(
      text.includes(`${runDetails(queued).command ?? ""}: stale`),
      "model sees the guidance command ID and its actual rejection state",
    );
    assert.match(text, /stale.*no new work was started/i);
    assert.match(text, /accepted.*not.*(publication|consumption)/i);
    assert.match(text, /pending.*not.*admitted/i);
    assert.match(text, /receipt.*(published|not observed)/i);
    assert.match(text, /exit.*(unknown|code)/i);
    if (runDetails(inspected).nativeReceipt === null) {
      assert.match(text, /Native completion receipt: not observed published/);
    } else {
      assert.ok(
        text.includes(
          `Native completion receipt: published (${runDetails(inspected).nativeReceipt ?? ""})`,
        ),
      );
    }
    assert.match(text, /Process exit: unknown; run completion does not imply process exit/);
  }
  const frozen = ["launch.json", "result.json", "output.txt"].map((name) =>
    fs.readFileSync(path.join(runDir(id), name)),
  );
  const oldPid = firstRequest().pid;
  const next = await call(
    "agent_runs",
    {
      action: "continue",
      id,
      prompt: "HOLD:replacement",
    },
    "replacement-launch",
  );
  assert.equal(next.isError, false, JSON.stringify(next));
  assert.notEqual(runDetails(next).id, id);
  await until(() => requests().some((r) => r.prompt === "HOLD:replacement"), "replacement ready");
  if (phase === "generation") {
    assert.notEqual(lastRequest().pid, oldPid);
    await until(
      () => fs.existsSync(path.join(root, "escalation-processed")),
      "old timer actually ran",
    );
    const live = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(next).id },
      "after-old-timer",
    );
    assert.equal(
      runDetails(live).process?.live,
      true,
      "old timer cannot kill new actor generation",
    );
    assert.equal(runDetails(live).completed, false);
    assert.ok(stopped !== undefined, "expected the stopped receipt");
    assert.equal(
      readValidated(
        AdmissionSchema,
        path.join(runDir(id), "admissions", `${runDetails(stopped).stopRequest ?? ""}.json`),
      ).state,
      "stale",
    );
  }
  fs.writeFileSync(path.join(root, "release-replacement"), "release");
  const outcome = await settled(runDetails(next).id);
  assert.equal(runDetails(outcome).output?.text ?? "", "CHILD_LITERAL_RESULT:HOLD:replacement");
  assert.equal(runDetails(outcome).status, "completed", "old Stop must not mark successor stopped");
  ["launch.json", "result.json", "output.txt"].forEach((name, index) => {
    assert.deepEqual(fs.readFileSync(path.join(runDir(id), name)), frozen[index]);
  });
  globalThis.setTimeout = originalTimeout;
}

/** @param {Fixture} fixture */
export async function verifyLineage(fixture) {
  const { agentDir, cwd, repo, sdk, settings } = fixture;
  // A generated child carries its parent's native ID in both variables; nothing else boots.
  const lineage = (/** @type {string} */ rootId, /** @type {string} */ parentId) => ({
    PI_INTERCOM_ROOT_SESSION_ID: rootId,
    PI_INTERCOM_PARENT_SESSION_ID: parentId,
  });
  for (const malformed of [
    { PI_INTERCOM_ROOT_SESSION_ID: "lineage-native-id" },
    { PI_INTERCOM_PARENT_SESSION_ID: "lineage-native-id" },
    lineage("", ""),
    lineage("lineage-native-id", "other-native-id"),
    lineage(" lineage-native-id ", " lineage-native-id "),
    lineage(" lineage-native-id", "lineage-native-id"),
    lineage(" ", " "),
  ]) {
    const label = JSON.stringify(malformed);
    const packageLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [path.join(repo, "dist/index.js")],
    });
    Object.assign(process.env, malformed);
    try {
      await packageLoader.reload();
    } finally {
      delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
      delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
    }
    // The actor's bootstrap refuses any extension load error, so no delegation can follow.
    const loaded = packageLoader.getExtensions();
    assert.deepEqual(loaded.extensions, [], label);
    assert.equal(loaded.errors.length, 1, label);
    assert.match(
      loaded.errors[0]?.error ?? "",
      /Child launch requires identical, unpadded root and parent native session IDs\./,
      label,
    );
  }
}

/** @param {Fixture} fixture */
export async function continuation(fixture) {
  const {
    LaunchSchema,
    call,
    childRegistered,
    cwd,
    faux,
    manager,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    sdk,
    session,
    settled,
  } = fixture;
  manager.appendSessionInfo("Calibration main");
  manager.appendMessage({
    role: "user",
    content: "A literal inherited calibration result",
    timestamp: Date.now(),
  });
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "earlier-call",
        name: "delegate",
        arguments: { prompt: "calibrate" },
      },
    ],
    provider: faux.getModel().provider,
    model: faux.getModel().id,
    api: faux.getModel().api,
    stopReason: "toolUse",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "earlier-call",
    toolName: "delegate",
    content: [{ type: "text", text: "CALIBRATION_7391" }],
    isError: false,
    timestamp: Date.now(),
  });
  session.refreshContext();
  const first = await settled(
    await call(
      "delegate",
      {
        prompt: "RECALL_LITERAL",
        model: "single-agent-fixture/literal-model",
        context: "fork",
      },
      "fork-calibration",
    ),
  );
  assert.equal(first.isError, false, JSON.stringify(first));
  assert.equal(runDetails(first).result?.status, "completed");
  assert.equal(runDetails(first).output?.text ?? "", "RECALLED_CALIBRATION_7391");
  const saved = readValidated(LaunchSchema, path.join(runDir(runDetails(first).id), "launch.json"));
  const fork = await childRegistered(runDetails(first).id);
  assert.equal(fork.name, `subagent-chat-${runDetails(first).id.slice(0, 8)}`);
  assert.equal(manager.getSessionName(), "Calibration main");
  const second = await call(
    "agent_runs",
    { action: "continue", id: runDetails(first).id, prompt: "HOLD:second" },
    "continue-one",
  );
  assert.notEqual(runDetails(second).id, runDetails(first).id);
  const requestFile = path.join(root, "requests.jsonl");
  for (const stage of ["prefix", "body"]) {
    await until(
      () => fs.existsSync(path.join(root, `request-${stage}`)),
      `native provider has written the request ${stage} without LF`,
    );
    const bytes = fs.readFileSync(requestFile, "utf8");
    const tail = bytes.slice(bytes.lastIndexOf("\n") + 1);
    if (stage === "prefix") {
      assert.throws(() => JSON.parse(tail), SyntaxError);
    } else {
      assert.equal(parseValidated(CommandRecordSchema, tail).prompt, "HOLD:second");
    }
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["RECALL_LITERAL"],
      "neither a partial nor a complete request body is published without LF",
    );
    fs.writeFileSync(path.join(root, `release-request-${stage}`), "release");
  }
  await until(
    () => requests().some((request) => request.prompt === "HOLD:second"),
    "continuation is in native provider",
  );
  const childPid = requestFor("HOLD:second").pid;
  const requestSize = fs.statSync(requestFile).size;
  fs.appendFileSync(requestFile, '{"invalid":\n');
  try {
    assert.throws(requests, SyntaxError, "malformed LF-published JSON is never hidden");
  } finally {
    fs.truncateSync(requestFile, requestSize);
  }
  process.kill(childPid, "SIGSTOP");
  let guidance;
  try {
    guidance = await call(
      "agent_runs",
      { action: "continue", id: runDetails(first).id, prompt: "GUIDANCE_LITERAL" },
      "continue-original",
    );
    const pending = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(second).id },
      "guidance-pending-inspect",
    );
    const pendingText = pending.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    assert.ok(pendingText.includes(`${runDetails(guidance).command ?? ""}: pending`));
    assert.match(pendingText, /pending.*not yet admitted/);
  } finally {
    process.kill(childPid, "SIGCONT");
  }
  assert.equal(runDetails(guidance).id, runDetails(second).id);
  assert.equal(runDetails(guidance).receipt, "guidance");
  assert.equal(runDetails(guidance).sessionId, saved.sessionId);
  assert.equal(runDetails(guidance).model, "single-agent-fixture/literal-model");
  const guidanceAdmission = path.join(
    runDir(runDetails(first).id),
    "admissions",
    `${runDetails(guidance).command ?? ""}.json`,
  );
  await until(
    () => fs.existsSync(guidanceAdmission),
    "actual actor admits live guidance before releasing held turn",
  );
  assert.equal(readValidated(AdmissionSchema, guidanceAdmission).state, "accepted");
  const accepted = await call(
    "agent_runs",
    { action: "inspect", id: runDetails(second).id },
    "guidance-accepted-inspect",
  );
  const acceptedText = accepted.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
  assert.ok(acceptedText.includes(`${runDetails(guidance).command ?? ""}: accepted`));
  assert.match(
    acceptedText,
    /accepted.*queue admission, not journal publication or model consumption/,
  );
  const nextSaved = readValidated(
    LaunchSchema,
    path.join(runDir(runDetails(second).id), "launch.json"),
  );
  /** @type {(keyof typeof nextSaved)[]} */
  const fields = ["sessionId", "sessionFile", "provider", "model", "thinking", "context", "cwd"];
  for (const field of fields) {
    assert.deepEqual(nextSaved[field], saved[field]);
  }
  fs.writeFileSync(path.join(root, "release-second"), "release");
  await until(
    () => fs.existsSync(path.join(runDir(runDetails(second).id), "result.json")),
    "successor result publishes",
  );
  assert.equal(
    requests().some((request) => request.prompt === "GUIDANCE_LITERAL"),
    true,
  );
  assert.equal(
    fs.readFileSync(path.join(runDir(runDetails(second).id), "output.txt"), "utf8"),
    "CHILD_LITERAL_RESULT:GUIDANCE_LITERAL",
    "accepted guidance remains inside the tracked native turn outcome",
  );
  assert.equal(new Set(requests().map((request) => request.pid)).size, 1);
  await verifyTerminalRunOutcomes(fixture);
  const nested = await settled(
    await call(
      "delegate",
      { prompt: "NESTED_LITERAL", model: "single-agent-fixture/literal-model" },
      "nested-policy",
    ),
  );
  assert.equal(nested.isError, false);
  assert.equal(
    readValidated(NestedResultSchema, path.join(root, "nested-result.json")).isError,
    true,
  );
  assert.equal(
    requests().some((request) => request.prompt === "UNAUTHORIZED_NESTED_CHILD"),
    false,
  );
  const foreign = sdk.SessionManager.create(cwd, path.join(root, "foreign"));
  assert.notEqual(foreign.getSessionId(), manager.getSessionId());
  fs.writeFileSync(
    path.join(root, "continuation-evidence.json"),
    JSON.stringify({
      entries: manager.getEntries(),
      requests: requests(),
      foreignId: foreign.getSessionId(),
    }),
  );
}

/** @param {Fixture} fixture */
async function verifyTerminalRunOutcomes(fixture) {
  const { call, completionNotice, manager, runDetails, runDir, sdk, settled, toolEnds } = fixture;
  const long = await settled(
    await call(
      "delegate",
      { prompt: "LONG_LITERAL", model: "single-agent-fixture/literal-model" },
      "long-output",
    ),
  );
  let output = runDetails(long).output?.text ?? "",
    offset = runDetails(long).output?.nextOffset;
  while (offset !== undefined) {
    // Each next page depends on the preceding native tool receipt's byte cursor.
    const page = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(long).id, offset },
      `page-${offset}`,
    );
    output += runDetails(page).output?.text ?? "";
    offset = runDetails(page).output?.nextOffset;
  }
  assert.equal(output, "😀雪".repeat(20000) + "END_LITERAL");
  const failedLaunch = await call(
    "delegate",
    { prompt: "FAIL_LITERAL", model: "single-agent-fixture/literal-model" },
    "model-failure",
  );
  assert.equal(failedLaunch.isError, false, "the launch receipt is honest, not the outcome");
  const failure = await settled(failedLaunch);
  const failureDetails = runDetails(failure);
  assert.equal(failureDetails.result?.status, "failed");
  assert.equal(runDetails(failure).output?.text ?? "", "ERROR_PARTIAL_LITERAL");
  assert.equal(runDetails(failure).result?.error, "CONTROLLED_MODEL_FAILURE");
  // Completed run remains warm-resident and renders "idle (warm-resident)".
  const longInspect = await call(
    "agent_runs",
    { action: "inspect", id: runDetails(long).id.slice(0, 8) },
    "inspect-completed-prefix",
  );
  assert.equal(runDetails(longInspect).id, runDetails(long).id);
  if (runDetails(longInspect).process?.live === true) {
    const longText = longInspect.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    assert.equal(runDetails(longInspect).process?.state, "idle (warm-resident)");
    assert.match(longText, /completed; admission admitted; idle \(warm-resident\)\./);
    assert.doesNotMatch(longText, /process live\./);
  }
  // Terminal failed run exits promptly rather than staying warm-resident for 5 minutes.
  const failedActor = readActorIdentity(runDir(failureDetails.id));
  await until(
    () =>
      fs.existsSync(path.join(runDir(failureDetails.id), `shutdown-${failedActor.token}.json`)) &&
      fs.existsSync(path.join(runDir(failureDetails.id), `exit-${failedActor.token}.json`)),
    "failed child actor writes shutdown and exit receipts promptly",
  );
  const failedInspect = await call(
    "agent_runs",
    { action: "inspect", id: failureDetails.id.slice(0, 8) },
    "inspect-failed-exited",
  );
  assert.equal(runDetails(failedInspect).process?.live, false);
  assert.equal(runDetails(failedInspect).process?.state, "exited");
  assert.equal(runDetails(failedInspect).process?.exitKnown, true);
  assert.match(
    completionNotice(failureDetails.id),
    /: failed\.[\s\S]*CONTROLLED_MODEL_FAILURE/,
    "the parent's completion notice carries the actual native failure",
  );
  const emitted = toolEnds.find((event) => event.toolCallId === "model-failure");
  assert.ok(emitted !== undefined && emitted.result !== undefined, "expected the emitted failure");
  assert.deepEqual(emitted.result.content, failedLaunch.content);
  assert.deepEqual(emitted.result.details, failedLaunch.details);
  const reopenedEntry = sdk.SessionManager.open(manager.getSessionFile() ?? "")
    .getEntries()
    .filter(isToolResultEntry)
    .find((entry) => entry.message.toolCallId === "model-failure");
  assert.ok(reopenedEntry !== undefined, "expected the reopened failure receipt");
  const reopened = reopenedEntry.message;
  assert.equal(reopened.isError, emitted.isError);
  assert.deepEqual(reopened.content, emitted.result.content);
  assert.deepEqual(reopened.details, JSON.parse(JSON.stringify(emitted.result.details)));
}
