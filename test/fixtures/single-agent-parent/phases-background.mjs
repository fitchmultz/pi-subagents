import { hasErrorCode, isRecord, isUnknownArray } from "../../../src/shared/unknown.ts";
import { isAssistantEntry } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  AdmissionSchema,
  ExitOutcomeSchema,
  StatusSchema,
  parseValidated,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import { arr, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function background(fixture) {
  const {
    LaunchSchema,
    call,
    completionNotice,
    notices,
    phase,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    runsTool,
    sdk,
    settled,
  } = fixture;
  /** A text entry of a child's native journal. */
  const ChildEntrySchema = obj(
    {
      type: opt(str()),
      id: opt(str()),
      message: opt(obj({ role: opt(str()), content: opt(unknown()) }, { open: true })),
    },
    { open: true },
  );
  /** The published assistant entries of a run's native journal, with their text. */
  const childAssistants = (/** @type {string} */ id) =>
    fs
      .readFileSync(
        readValidated(LaunchSchema, path.join(runDir(id), "launch.json")).sessionFile,
        "utf8",
      )
      .split("\n")
      .slice(0, -1)
      .map((line) => parseValidated(ChildEntrySchema, line))
      .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
      .map((entry) => ({
        id: entry.id,
        text: (isUnknownArray(entry.message?.content) ? entry.message.content : [])
          .map((block) =>
            isRecord(block) && typeof block["text"] === "string" ? block["text"] : "",
          )
          .join(""),
      }));
  const replyText = (/** @type {{ content: { type?: string, text?: string }[] }} */ reply) =>
    reply.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
  // The fixture child holds its background work on this file; its shell runs in the project cwd.
  const backgroundCommand = "while [ ! -e ../release-job ]; do sleep 0.05; done; echo JOB_DONE";
  const lifecycle = () =>
    fs
      .readFileSync(path.join(root, "run-lifecycle.jsonl"), "utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        /** @type {unknown} */
        const record = JSON.parse(line);
        assert.ok(isRecord(record));
        const { at, ...metadata } = record;
        if (!("native" in metadata)) {
          assert.ok(typeof at === "number" && Number.isSafeInteger(at) && at > 0);
        }
        return metadata;
      });
  const released = (/** @type {string} */ id) =>
    until(
      () => lifecycle().some((event) => event["childRunId"] === id && event["kind"] === "release"),
      "the child publishes its release on the native bus",
    );
  const identity = (/** @type {string} */ id) => {
    const { sessionId, rootId, owner, predecessor } = readValidated(
      LaunchSchema,
      path.join(runDir(id), "launch.json"),
    );
    return {
      version: 1,
      sessionId,
      childRunId: id,
      rootId,
      owner,
      ...(predecessor === undefined ? {} : { predecessor }),
    };
  };
  const nativeStart = { native: "agent_start" };
  /** Official Pi: the child has no background_command, and its run ends at the first idle. */
  async function withoutBackgroundWork() {
    const model = "single-agent-fixture/literal-model";
    const done = await settled(
      await call("delegate", { prompt: "BACKGROUND_JOB", model }, "background-launch"),
    );
    assert.equal(runDetails(done).status, "completed");
    assert.equal(runDetails(done).output?.text ?? "", "BACKGROUND_INTERIM");
    assert.equal(runDetails(done).waiting, undefined);
    assert.equal(requestFor("BACKGROUND_JOB").tools?.includes("background_command"), false);
    assert.equal(requests().length, 2, "nothing woke the child after its turn");
    const main = identity(runDetails(done).id);
    await released(main.childRunId);
    assert.deepEqual(lifecycle(), [
      { native: "session_start", sessionId: main.sessionId },
      { ...main, kind: "bind" },
      nativeStart,
      { ...main, kind: "release", reason: "completed" },
    ]);
  }

  /** A waiting run as its parent sees it: the list row, the inspection and the absent result. */
  function backgroundRun(/** @type {string} */ id) {
    const signal = new AbortController().signal;
    const inspect = () =>
      runsTool().execute("background-inspect", { action: "inspect", id }, signal);
    const row = async () =>
      replyText(await runsTool().execute("background-list", { action: "list" }, signal))
        .split("\n")
        .find((line) => line.startsWith(`${id} `)) ?? "";
    const escaped = (/** @type {string} */ text) => text.replaceAll(/[()[\]$.*|\\]/g, "\\$&");
    const running = `${escaped(`${id} running`)}(?: \\d+t(?: \\d+c)? \\$\\d+\\.\\d{2})? ${escaped("[waiting on ")}`;
    const waitingRow =
      phase === "background-script"
        ? new RegExp(`^${running}"[^"\\n]+"\\]$`)
        : new RegExp(`^${running}${escaped(`${JSON.stringify(backgroundCommand)}]`)}$`);
    return {
      inspect,
      /** The run's recorded wait, once the actor has published one newer than `after`. */
      waiting: async (/** @type {number} */ after, /** @type {string} */ why) => {
        for (const deadline = Date.now() + 15000; ;) {
          const details = runDetails(await inspect());
          assert.equal(details.result, undefined, details.result?.error ?? why);
          if (details.waiting !== undefined && details.waiting.since > after) {
            assert.match(await row(), waitingRow);
            return details.waiting;
          }
          assert.ok(Date.now() < deadline, why);
          await delay(20);
        }
      },
      pending: () => {
        assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
        assert.equal(notices().length, 0);
      },
    };
  }
  /** Guidance for a waiting run is consumed inside that run, which then waits again. */
  async function guideBackgroundWork(
    /** @type {string} */ id,
    /** @type {ReturnType<typeof backgroundRun>} */ run,
    /** @type {number} */ since,
  ) {
    const guided = await call(
      "agent_runs",
      { action: "continue", id, prompt: "BACKGROUND_GUIDED" },
      "background-guidance",
    );
    assert.equal(runDetails(guided).receipt, "guidance");
    await run.waiting(since, "the guided turn ends inside the run, which waits again");
    run.pending();
    assert.equal(requests().at(-1)?.prompt, "BACKGROUND_GUIDED");
    assert.equal(
      readValidated(
        AdmissionSchema,
        path.join(runDir(id), "admissions", `${runDetails(guided).command ?? ""}.json`),
      ).state,
      "accepted",
    );
    assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
  }
  /** A rejected native prompt doesn't finish the assignment or relinquish its live job. */
  async function rejectGuidance(
    /** @type {string} */ id,
    /** @type {ReturnType<typeof backgroundRun>} */ run,
    /** @type {number} */ since,
  ) {
    const count = requests().length;
    const guided = await call(
      "agent_runs",
      { action: "continue", id, prompt: "BACKGROUND_REJECT_GUIDANCE" },
      "rejected-background-guidance",
    );
    assert.equal(runDetails(guided).receipt, "guidance");
    // Native input removes the fixture provider before auth, so no model run starts.
    const waiting = await run.waiting(since, "a rejected prompt leaves the original job waiting");
    run.pending();
    assert.equal(requests().length, count);
    return waiting;
  }
  /** The whole run, wake included, is one result: its text and usage end at the last entry. */
  async function finishedBackgroundWork(
    /** @type {string} */ id,
    /** @type {RegExp} */ final,
    /** @type {string[]} */ earlier,
  ) {
    const done = runDetails(await settled(id));
    const output = done.output?.text ?? "";
    assert.equal(done.status, "completed");
    assert.match(output, final);
    assert.equal(done.waiting, undefined);
    assert.equal(fs.existsSync(path.join(runDir(id), "waiting.json")), false);
    assert.equal(notices().length, 1, "one completion for the run");
    assert.match(
      completionNotice(id),
      new RegExp(
        `^Agent run ${id}: completed\\. \\[\\d+ turns?, \\d+ compactions?, \\$\\d+\\.\\d{2}\\] For review\\.\\n`,
      ),
    );
    assert.ok(completionNotice(id).includes(`\n${output}`));
    const published = childAssistants(id);
    assert.deepEqual(
      published.map((entry) => entry.text),
      [...earlier, output],
    );
    assert.equal(done.result?.terminalEntryId, published.at(-1)?.id);
    assert.deepEqual(
      done.result?.contributions?.map((entry) => entry.id),
      published.map((entry) => `${done.sessionId}:${entry.id ?? ""}`),
    );
  }
  /**
   * A child that ends its turn while its own job or background script is pending keeps one run
   * open: the parent gets one completion, with the text the child wrote after the wake.
   */
  async function backgroundWork() {
    const model = "single-agent-fixture/literal-model";
    const prompt = phase === "background-script" ? "BACKGROUND_SCRIPT" : "BACKGROUND_JOB";
    const id = runDetails(await call("delegate", { prompt, model }, "background-launch")).id;
    const run = backgroundRun(id);
    const first = await run.waiting(0, "the idle child's run waits on its background work");
    run.pending();
    assert.equal(first.work.length, 1);
    const [item] = first.work;
    assert.ok(item !== undefined);
    assert.equal(requestFor(prompt).tools?.includes("background_command"), true);
    const inspected = await run.inspect();
    if (phase === "background-job") {
      const details = runDetails(inspected);
      assert.ok(details.sessionFile !== undefined);
      const entries = sdk.SessionManager.open(details.sessionFile).getEntries();
      assert.equal(entries.filter(isAssistantEntry).length, 2, "tool call and interim reply");
      assert.equal(
        details.telemetry?.turns,
        2,
        "the waiting child published both turns without hints",
      );
    }
    const inspectedLines = replyText(inspected).split("\n");
    const waitingStart = inspectedLines.findIndex((line) => line.startsWith("Waiting since "));
    assert.ok(
      waitingStart >= 4,
      `expected waiting header in inspect output:\n${inspectedLines.join("\n")}`,
    );
    assert.deepEqual(inspectedLines.slice(waitingStart, waitingStart + 2), [
      `Waiting since ${new Date(first.since).toISOString().slice(0, 19)}Z on the child's own background work; the run ends when it does, and stop cancels it:`,
      `  ${item.id}: ${JSON.stringify(item.description)}`,
    ]);
    if (phase === "background-stop") {
      const afterRejection = await rejectGuidance(id, run, first.since);
      assert.equal(afterRejection.work[0]?.id, item.id);
      await stopBackgroundWork(id, item.id);
      const main = identity(id);
      assert.deepEqual(lifecycle(), [
        { native: "session_start", sessionId: main.sessionId },
        { ...main, kind: "bind" },
        nativeStart,
        { ...main, kind: "wait" },
        { ...main, kind: "release", reason: "stopped" },
      ]);
      return;
    }
    const guided = phase === "background-guidance";
    if (guided) {
      const afterRejection = await rejectGuidance(id, run, first.since);
      assert.equal(afterRejection.work[0]?.id, item.id);
      const restored = await call(
        "agent_runs",
        { action: "continue", id, prompt: "BACKGROUND_RESTORE_PROVIDER" },
        "restore-background-provider",
      );
      assert.equal(runDetails(restored).receipt, "guidance");
      const afterRestore = await run.waiting(afterRejection.since, "the fixture provider returns");
      const handled = await call(
        "agent_runs",
        { action: "continue", id, prompt: "LIFECYCLE_HANDLED_INPUT" },
        "handle-guidance-in-preflight",
      );
      assert.equal(runDetails(handled).receipt, "guidance");
      const afterHandled = await run.waiting(
        afterRestore.since,
        "preflight settled without a native turn",
      );
      await guideBackgroundWork(id, run, afterHandled.since);
    }
    fs.writeFileSync(path.join(root, "release-job"), "");
    await finishedBackgroundWork(
      id,
      phase === "background-script"
        ? /^CHILD_LITERAL_RESULT:Background run \S+ completed\.\n[^]*SCRIPT_DONE/
        : new RegExp(
            `^CHILD_LITERAL_RESULT:Background commands finished:\\n\\{"id":"${item.id}","status":"succeeded","exitCode":0,`,
          ),
      ["", "BACKGROUND_INTERIM", ...(guided ? ["CHILD_LITERAL_RESULT:BACKGROUND_GUIDED"] : [])],
    );
    if (phase === "background-job") {
      await released(id);
      assert.equal(
        fs.existsSync(path.join(root, "stale-background-wait")),
        false,
        "native background wake clears waiting before reporting foreground resume",
      );
    }
    if (guided) {
      const main = identity(id);
      const handled = runDetails(
        await settled(
          await call(
            "agent_runs",
            { action: "continue", id, prompt: "LIFECYCLE_HANDLED_INPUT" },
            "handle-successor-in-preflight",
          ),
        ),
      );
      assert.equal(handled.status, "failed");
      assert.equal(handled.sessionId, main.sessionId);
      const successor = identity(handled.id);
      assert.equal(successor.predecessor, id);
      assert.equal(successor.rootId, id);
      await released(successor.childRunId);
      assert.deepEqual(lifecycle(), [
        { native: "session_start", sessionId: main.sessionId },
        { ...main, kind: "bind" },
        nativeStart,
        { ...main, kind: "wait" },
        { native: "input_handled" },
        nativeStart,
        { ...main, kind: "resume" },
        { ...main, kind: "wait" },
        nativeStart,
        { ...main, kind: "resume" },
        { ...main, kind: "release", reason: "completed" },
        { ...successor, kind: "bind" },
        { native: "input_handled" },
        { ...successor, kind: "release", reason: "failed" },
      ]);
    }
  }
  /** Stop cancels the child's job before it aborts the session; the run's result is `stopped`. */
  async function stopBackgroundWork(/** @type {string} */ id, /** @type {string} */ job) {
    const launch = readValidated(LaunchSchema, path.join(runDir(id), "launch.json"));
    const directory = path.join(
      path.dirname(launch.sessionFile),
      "background-commands",
      launch.sessionId,
      job,
    );
    // Current forks keep the process state in control/; older forks put it next to job.json.
    const control = path.join(directory, "control");
    const file = path.join(fs.existsSync(control) ? control : directory, "state.json");
    await until(() => fs.existsSync(file), "native background job publishes process state");
    const state = () => readValidated(StatusSchema, file).status;
    assert.equal(state(), "running");
    const actor = readActorIdentity(runDir(id));
    const exited = () => {
      try {
        process.kill(actor.pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    };
    const result = path.join(runDir(id), "result.json");
    const started = performance.now();
    /** @type {Record<string, number>} */
    const elapsed = {};
    const observe = () => {
      for (const [name, seen] of [
        ["result", fs.existsSync(result)],
        ["jobCancelled", state() === "cancelled"],
        ["actorExit", exited()],
      ]) {
        if (seen === true && elapsed[String(name)] === undefined) {
          elapsed[String(name)] = Math.round(performance.now() - started);
        }
      }
      return Object.keys(elapsed).length === 3;
    };
    const watch = setInterval(observe, 5);
    try {
      const stop = await call("agent_runs", { action: "stop", id }, "background-stop");
      assert.equal(runDetails(stop).stopAcknowledged, false);
      const stopped = runDetails(await settled(id, "Stop publishes the stopped result"));
      assert.ok(stopped.result !== undefined, "the stopped run publishes a result");
      assert.equal(stopped.result.status, "stopped");
      assert.equal(stopped.waiting, undefined);
      assert.match(completionNotice(id), /: stopped\./);
      await until(observe, "Stop cancels the child's job and its actor exits");
    } finally {
      clearInterval(watch);
    }
    assert.equal(state(), "cancelled");
    assert.equal(
      fs.existsSync(path.join(root, "release-job")),
      false,
      "the job was never released",
    );
    assert.equal(notices().length, 1);
    const exitFile = path.join(runDir(id), `exit-${actor.token}.json`);
    await until(() => fs.existsSync(exitFile), "the parent records the actor's exit");
    const exit = readValidated(ExitOutcomeSchema, exitFile);
    const shutdown = readValidated(
      obj({ errors: arr(str()) }, { open: true }),
      path.join(runDir(id), `shutdown-${actor.token}.json`),
    );
    assert.equal(
      shutdown.errors.filter((error) => /No API key.*single-agent-fixture/.test(error)).length,
      1,
      "a rejected guidance prompt is reported once in the actor's diagnostics",
    );
    console.log(JSON.stringify({ stopElapsedMs: elapsed, actorExit: exit }));
  }

  // The selected SDK states the capability: official Pi has neither API.
  const hostWaits =
    typeof sdk.createBackgroundCommandExtension === "function" &&
    typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function";
  if (hostWaits) {
    await backgroundWork();
  } else if (phase === "background-job") {
    await withoutBackgroundWork();
  } else {
    fs.writeFileSync(path.join(root, "background-work-unsupported"), "");
  }
  if (phase === "background-job") {
    fs.writeFileSync(path.join(root, "fail-run-journal-boundary"), "");
    const failed = runDetails(
      await settled(
        await call(
          "delegate",
          { model: "single-agent-fixture/literal-model", prompt: "UNREACHED_JOURNAL_BOUNDARY" },
          "fail-journal-boundary",
        ),
      ),
    );
    assert.equal(failed.result?.status, "failed");
    assert.match(failed.result.error ?? "", /Synthetic journal boundary failure/);
    const bound = identity(failed.id);
    assert.deepEqual(lifecycle().slice(-3), [
      { native: "session_start", sessionId: bound.sessionId },
      { ...bound, kind: "bind" },
      { ...bound, kind: "release", reason: "failed" },
    ]);
    await until(
      () => fs.readdirSync(runDir(failed.id)).some((entry) => /^exit-.+\.json$/.test(entry)),
      "the child exits after the failed journal capture",
    );
  }
}
