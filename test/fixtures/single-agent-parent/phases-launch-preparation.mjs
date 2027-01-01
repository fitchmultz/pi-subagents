import { hasErrorCode } from "../../../src/shared/unknown.ts";
import { OwnershipLock } from "../../../src/agent/ownership-lock.ts";
import { contentText } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  ExitOutcomeSchema,
  FaultSchema,
  JournalEntrySchema,
  SessionHeaderSchema,
  SpawnErrorSchema,
  currentRunId,
  isCompletionIdentity,
  parseValidated,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function launchBurst(fixture) {
  const { delegateTool, runDir, runDetails, requests, settled } = fixture;
  const model = "single-agent-fixture/literal-model";
  const base = path.dirname(runDir("unused"));
  /** @type {PromiseWithResolvers<string>} */
  const entered = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  const open = fs.promises.open;
  const cancelled = new AbortController();
  let blocked = false;
  fs.promises.open = async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (
      typeof file === "string" &&
      file.startsWith(`${base}${path.sep}`) &&
      path.basename(file) === "commands" &&
      typeof flags === "number" &&
      (flags & fs.constants.O_DIRECTORY) !== 0 &&
      !blocked
    ) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        blocked = true;
        entered.resolve(file);
        await release.promise;
        await sync();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  const slow = delegateTool().execute(
    "burst-slow",
    { prompt: "BURST_SLOW", model },
    cancelled.signal,
  );
  try {
    const commands = await Promise.race([
      entered.promise,
      slow.then(() =>
        assert.fail("delegation finished without awaiting asynchronous Run directory durability"),
      ),
    ]);
    assert.equal(typeof commands, "string");
    const directory = path.dirname(commands);
    const id = path.basename(directory);
    assert.equal(fs.existsSync(path.join(directory, "launch.json")), true);
    assert.equal(fs.existsSync(path.join(commands, `${id}.json`)), true);
    assert.equal(fs.existsSync(path.join(directory, "actor.lock")), false);
    assert.throws(() => {
      const lock = new OwnershipLock(directory);
      lock.close();
    }, /Agent ownership is changing/);
    const fast = await delegateTool().execute("burst-fast", { prompt: "BURST_FAST", model });
    assert.equal(
      runDetails(await settled(fast)).output?.text,
      "CHILD_LITERAL_RESULT:BURST_FAST",
      "an independent launch reaches the native provider and reports while the first cannot start",
    );
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["BURST_FAST"],
    );
    // The command was published, so a turn abort may not retract it.
    cancelled.abort();
    release.resolve();
    assert.equal(runDetails(await slow).receipt, "launch");
    assert.equal(runDetails(await settled(id)).output?.text, "CHILD_LITERAL_RESULT:BURST_SLOW");
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["BURST_FAST", "BURST_SLOW"],
    );
  } finally {
    release.resolve();
    fs.promises.open = open;
    syncBuiltinESMExports();
    await Promise.allSettled([slow]);
  }
}

/** @param {Fixture} fixture */
export async function launchPreparation(fixture) {
  const {
    call,
    cwd,
    faux,
    fauxAssistantMessage,
    manager,
    nativeStarts,
    noticeContent,
    notices,
    phase,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    runsDetails,
    seed,
    seedFile,
    session,
    settled,
  } = fixture;
  let runId = seed?.runId;
  const faultFile = path.join(root, "preparation-fault.json");
  if (phase !== "launch-preparation-reopen") {
    const receipt = await call(
      "delegate",
      { prompt: "HOLD:first", model: "single-agent-fixture/literal-model" },
      "preparation-valid-launch",
    );
    assert.equal(receipt.isError, false, JSON.stringify(receipt));
    runId = runDetails(receipt).id;
    await until(
      () => requests().some((request) => request.prompt === "HOLD:first"),
      "valid child reaches the actual native provider before preparation fails",
    );
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId,
        sessionId: manager.getSessionId(),
        sessionFile: manager.getSessionFile(),
        childPid: requestFor("HOLD:first").pid,
      }),
    );
    const writeFile = fs.promises.writeFile;
    const base = path.dirname(runDir(currentRunId(runId)));
    let faults = 0;
    fs.promises.writeFile = async (file, body, options) => {
      let text;
      if (typeof body === "string") {
        text = body;
      } else if (Buffer.isBuffer(body)) {
        text = body.toString("utf8");
      }
      if (
        typeof file === "string" &&
        text !== undefined &&
        file.startsWith(base + path.sep) &&
        file.endsWith(".jsonl") &&
        typeof options === "object" &&
        options !== null &&
        options.flag === "wx" &&
        faults === 0
      ) {
        faults++;
        const header = parseValidated(SessionHeaderSchema, text.split("\n")[0] ?? "");
        assert.equal(header.type, "session");
        assert.equal(header.cwd, cwd);
        assert.notEqual(header.id, manager.getSessionId());
        // Fail the real prepared native session write after partial filesystem progress.
        const retained = phase === "launch-preparation-fork-failure" ? text : text.slice(0, 17);
        await writeFile(file, retained, options);
        await writeFile(faultFile, JSON.stringify({ file, retained }));
        if (phase === "launch-preparation-crash") {
          process.kill(process.pid, "SIGKILL");
        }
        throw Object.assign(new Error("CONTROLLED_NATIVE_PREPARATION_EIO"), { code: "EIO" });
      }
      await writeFile(file, body, options);
    };
    try {
      const failed = await call(
        "delegate",
        {
          prompt: "PREPARATION_MUST_NOT_LAUNCH",
          model: "single-agent-fixture/literal-model",
          context: phase === "launch-preparation-fork-failure" ? "fork" : "fresh",
        },
        "preparation-failed-launch",
      );
      assert.equal(failed.isError, true, JSON.stringify(failed));
      assert.match(JSON.stringify(failed.content), /CONTROLLED_NATIVE_PREPARATION_EIO/);
      assert.equal(faults, 1, "fault reached the actual native session write");
    } finally {
      fs.promises.writeFile = writeFile;
    }
  }
  const failedDirectory = path.dirname(readValidated(FaultSchema, faultFile).file);
  assert.equal(fs.existsSync(failedDirectory), true, "unpublished native journals are retained");
  assert.equal(fs.existsSync(path.join(failedDirectory, "launch.json")), false);
  assert.equal(fs.existsSync(path.join(failedDirectory, "commands")), false);
  assert.equal(fs.existsSync(path.join(failedDirectory, "actor.lock")), false);
  assert.equal(
    fs.readFileSync(readValidated(FaultSchema, faultFile).file, "utf8"),
    readValidated(FaultSchema, faultFile).retained,
    "preparation errors retain exact native filesystem evidence, including torn writes",
  );
  if (phase === "launch-preparation-fork-failure") {
    const journal = readValidated(FaultSchema, faultFile)
      .retained.trim()
      .split("\n")
      .map((text) => parseValidated(JournalEntrySchema, text));
    assert.equal(journal[0]?.parentSession, manager.getSessionFile() ?? "");
    assert.equal(
      journal[0].cacheSessionId,
      manager.getSessionId(),
      "the fork sends providers the session id its copied conversation was cached under",
    );
    assert.ok(journal.length > 1, "the unpublished fork includes inherited native entries");
    assert.ok(
      journal.some(
        (entry) =>
          entry.type === "message" &&
          entry.message !== undefined &&
          entry.message.role === "toolResult",
      ),
      "the retained native branch includes prior tool evidence",
    );
  }
  await session.waitForIdle();
  const listed = await call("agent_runs", { action: "list" }, "preparation-list-valid");
  assert.equal(listed.isError, false, JSON.stringify(listed));
  assert.deepEqual(
    runsDetails(listed).runs.map((run) => run.id),
    [runId],
  );
  faux.setResponses([fauxAssistantMessage("PREPARATION_COMPLETION_PROCESSED")]);
  fs.writeFileSync(path.join(root, "release-first"), "release");
  await until(
    () =>
      notices().some(
        (notice) => isCompletionIdentity(notice.details) && notice.details.id === runId,
      ),
    "valid native completion still reaches the journal despite failed preparation",
  );
  await session.waitForIdle();
  assert.equal(notices().length, 1);
  assert.match(
    noticeContent(),
    phase === "launch-preparation-reopen" ? /: stopped\./ : /CHILD_LITERAL_RESULT:HOLD:first/,
  );
  const completed = await call("agent_runs", { action: "list" }, "preparation-list-completed");
  assert.equal(completed.isError, false, JSON.stringify(completed));
  assert.equal(runsDetails(completed).runs[0]?.completed, true);
  const sibling = await settled(
    await call(
      "delegate",
      {
        prompt: "PREPARATION_RECOVERY_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "preparation-recovery-launch",
    ),
  );
  assert.equal(sibling.isError, false, JSON.stringify(sibling));
  assert.equal(
    runDetails(sibling).output?.text ?? "",
    "CHILD_LITERAL_RESULT:PREPARATION_RECOVERY_LITERAL",
  );
  assert.deepEqual(
    requests().map((request) => request.prompt),
    ["HOLD:first", "PREPARATION_RECOVERY_LITERAL"],
    "actual provider completion establishes that the failed launch dispatched no child",
  );
  const starts = nativeStarts();
  assert.deepEqual(
    starts.map((start) => start.sessionId).sort(),
    [runsDetails(completed).runs[0]?.sessionId, runDetails(sibling).sessionId].sort((a, b) =>
      String(a).localeCompare(String(b)),
    ),
    "only the admitted valid run and recovery sibling initialized native actors",
  );
  const launchFile = path.join(runDir(currentRunId(runId)), "launch.json");
  const originalLaunch = fs.readFileSync(launchFile);
  try {
    fs.writeFileSync(launchFile, "{}");
    const corrupted = await call("agent_runs", { action: "list" }, "preparation-invalid-launch");
    assert.equal(corrupted.isError, false);
    assert.ok(contentText(corrupted).includes(`${currentRunId(runId)} unavailable`));
  } finally {
    fs.writeFileSync(launchFile, originalLaunch);
  }
}

/** @param {Fixture} fixture */
export async function launchPreSpawn(fixture) {
  const { call, publishedRecords, requestFor, requests, root, runDetails, runDir, settled } =
    fixture;
  const model = "single-agent-fixture/literal-model";
  const target = path.join(root, "launch-cwd");
  const moved = `${target}.moved`;
  fs.mkdirSync(target);
  const first = await settled(
    await call("delegate", { prompt: "PRE_SPAWN_FIRST", cwd: target, model }, "pre-spawn-first"),
  );
  assert.equal(runDetails(first).output?.text ?? "", "CHILD_LITERAL_RESULT:PRE_SPAWN_FIRST");
  const id = runDetails(first).id;
  const actorPid = requestFor("PRE_SPAWN_FIRST").pid;
  await call("agent_runs", { action: "stop", id }, "pre-spawn-stop");
  await until(() => {
    try {
      process.kill(actorPid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  }, "the resident actor actually exits before its cwd changes");
  const prompt = "PRE_SPAWN_RECOVERED";
  // Each OS refusal happens before any process exists; the next attempt must reach the OS again.
  const getuid = process.getuid;
  assert.ok(getuid !== undefined, "expected a unix uid");
  const canTestEacces = getuid() !== 0;
  if (!canTestEacces) {
    console.error("Skipped the EACCES cwd refusal: root may enter a mode-000 directory.");
  }
  try {
    // Missing or non-directory cwd fails before creating a successor or calling spawn().
    fs.renameSync(target, moved);
    const missingRefused = await call(
      "agent_runs",
      { action: "continue", id, prompt },
      "pre-spawn-ENOENT",
    );
    assert.equal(missingRefused.isError, true, JSON.stringify(missingRefused));
    assert.ok(contentText(missingRefused).includes(target), contentText(missingRefused));
    assert.match(contentText(missingRefused), /Pass an existing directory via cwd/);
    assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
    assert.equal(fs.existsSync(path.join(runDir(id), "spawn-error.json")), false);

    fs.writeFileSync(target, "");
    const notDirRefused = await call(
      "agent_runs",
      { action: "continue", id, prompt },
      "pre-spawn-ENOTDIR",
    );
    assert.equal(notDirRefused.isError, true, JSON.stringify(notDirRefused));
    assert.ok(contentText(notDirRefused).includes(target), contentText(notDirRefused));
    assert.match(contentText(notDirRefused), /Pass an existing directory via cwd/);
    assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
    assert.equal(fs.existsSync(path.join(runDir(id), "spawn-error.json")), false);

    if (canTestEacces) {
      fs.rmSync(target);
      fs.mkdirSync(target, { mode: 0o000 });
      const eaccesRefused = await call(
        "agent_runs",
        { action: "continue", id, prompt },
        "pre-spawn-EACCES",
      );
      assert.equal(eaccesRefused.isError, true, JSON.stringify(eaccesRefused));
      assert.match(contentText(eaccesRefused), /\bEACCES\b/, "native OS diagnostic");
      assert.match(
        readValidated(SpawnErrorSchema, path.join(runDir(id), "spawn-error.json")).error,
        /\bEACCES\b/,
        "asynchronous spawn failures keep their saved native record",
      );
    }
  } finally {
    if (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true) {
      fs.chmodSync(target, 0o700);
      fs.rmdirSync(target);
    } else {
      fs.rmSync(target, { force: true });
    }
    fs.renameSync(moved, target);
  }
  const recovered = await settled(
    await call("agent_runs", { action: "continue", id, prompt }, "pre-spawn-recovered"),
  );
  assert.equal(recovered.isError, false, JSON.stringify(recovered));
  assert.equal(runDetails(recovered).output?.text ?? "", `CHILD_LITERAL_RESULT:${prompt}`);
  assert.equal(fs.realpathSync(runDetails(recovered).cwd ?? ""), fs.realpathSync(target));
  assert.deepEqual(
    requests().map((request) => request.prompt),
    ["PRE_SPAWN_FIRST", prompt],
    "refused launches dispatched nothing and the restored launch runs the queued prompt once",
  );
  assert.equal(
    publishedRecords("native-actor-starts.jsonl").length,
    2,
    "only the first actor and the restored relaunch started",
  );
}

/** @param {Fixture} fixture */
export async function stopBeforeAdmission(fixture) {
  const { LaunchSchema, call, enqueue, requests, root, runDetails, runDir, settled } = fixture;
  // Hold session_start until Run and the matching Stop are both durable.
  // Otherwise the actor can start the prompt before the parent queues Stop.
  const launched = await call(
    "delegate",
    { prompt: "HOLD:stop-batch", model: "single-agent-fixture/literal-model" },
    "stop-batch-launch",
  );
  const id = runDetails(launched).id;
  const launch = readValidated(LaunchSchema, path.join(runDir(id), "launch.json"));
  const actor = readActorIdentity(runDir(id));
  try {
    const entered = path.join(root, "entered");
    await until(() => fs.existsSync(entered), "native session_start entered");
    assert.equal(Number(fs.readFileSync(entered)), actor.pid);
    enqueue(path.dirname(runDir(id)), launch, { action: "stop", actorToken: actor.token });
  } finally {
    fs.writeFileSync(path.join(root, "release-gate"), "");
  }
  const stopped = runDetails(await settled(id, "Stop fences the batched run before its prompt"));
  assert.ok(stopped.result !== undefined, "the stopped run publishes a result");
  assert.equal(stopped.result.status, "stopped");
  assert.equal(stopped.result.error, "Stopped before the run started; no prompt was submitted.");
  assert.deepEqual(stopped.result.contributions, []);
  assert.equal(
    requests().some((request) => request.prompt === "HOLD:stop-batch"),
    false,
    "the batched run's prompt never reached the child provider",
  );
  const exitFile = path.join(runDir(id), `exit-${actor.token}.json`);
  await until(() => fs.existsSync(exitFile), "the stopped actor exits");
  const exit = readValidated(ExitOutcomeSchema, exitFile);
  assert.equal(exit.signal, null, "no deadline escalation was needed");
  assert.equal(exit.code, 0, "the fenced actor exits cleanly");
}

/** @param {Fixture} fixture */
export async function delegateCancelAfterPreparation(fixture) {
  const { LaunchSchema, agentDir, delegateTool, manager, root, runDetails, runDir, settled } =
    fixture;
  // The handoff point: a cancellation before publication refuses the delegation; once
  // the run command is durable, a cancellation no longer retracts the launch.
  const before = new AbortController();
  const cancelled = delegateTool().execute(
    "cancel-before-publication",
    { prompt: "HOLD:cancelbefore", model: "single-agent-fixture/literal-model" },
    before.signal,
  );
  before.abort();
  await assert.rejects(cancelled, /Delegation cancelled before launch/);
  const base = path.join(agentDir, "sessions", "agent-runs", manager.getSessionId());
  const launchOf = (/** @type {string} */ prompt) => {
    try {
      return fs
        .readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(base, entry.name, "launch.json"))
        .filter((file) => fs.existsSync(file))
        .map((file) => readValidated(LaunchSchema, file))
        .find((launch) => launch.prompt === prompt);
    } catch {
      return;
    }
  };
  const model = "single-agent-fixture/literal-model";
  const beforePublish = new AbortController();
  const open = fs.promises.open;
  fs.promises.open = async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (
      typeof file === "string" &&
      file.startsWith(`${base}${path.sep}`) &&
      path.basename(path.dirname(file)) === "commands" &&
      flags === "wx"
    ) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        beforePublish.abort();
      };
    }
    return handle;
  };
  try {
    await assert.rejects(
      delegateTool().execute(
        "cancel-during-command-sync",
        { prompt: "CANCEL_BEFORE_LINK", model },
        beforePublish.signal,
      ),
      /Delegation cancelled after preparation; no run was started/,
    );
  } finally {
    fs.promises.open = open;
  }
  const rejected = launchOf("CANCEL_BEFORE_LINK");
  assert.ok(rejected, "launch was prepared");
  assert.deepEqual(fs.readdirSync(path.join(runDir(rejected.id), "commands")), []);
  assert.equal(fs.existsSync(path.join(runDir(rejected.id), "actor.lock")), false);

  const controller = new AbortController();
  const pending = delegateTool().execute(
    "cancel-after-preparation",
    { prompt: "HOLD:cancelprep", model },
    controller.signal,
  );
  await until(() => launchOf("HOLD:cancelprep") !== undefined, "delegate publishes its launch");
  const found = launchOf("HOLD:cancelprep");
  assert.ok(found !== undefined, "delegate publishes its launch");
  const command = path.join(runDir(found.id), "commands", `${found.id}.json`);
  await until(() => fs.existsSync(command), "the delegated run command is published");
  // Publication is irreversible: aborting the delegating turn cannot retract it.
  controller.abort();
  const launched = await pending;
  assert.equal(runDetails(launched).receipt, "launch");
  fs.writeFileSync(path.join(root, "release-cancelprep"), "release");
  assert.equal(runDetails(await settled(found.id)).result?.status, "completed");
}

/** @param {Fixture} fixture */
export async function attachmentRefusal(fixture) {
  const {
    AttachmentSchema,
    InMemoryCredentialStore,
    agentDir,
    agents,
    cwd,
    fauxProvider,
    manager,
    runsTool,
    sdk,
  } = fixture;
  // One session, one live main: a second main refuses a live foreign owner's attachment.
  await runsTool().execute("attach-first", { action: "list" });
  const ownerDir = path.join(agentDir, "sessions", "agent-runs", manager.getSessionId());
  const file = path.join(ownerDir, "attachment.json");
  const original = readValidated(AttachmentSchema, file);
  assert.equal(original.pid, process.pid, "the parent main attached first");
  assert.equal(original.attached, true);
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  let second;
  try {
    assert.ok(sleeper.pid !== undefined);
    fs.writeFileSync(
      file,
      JSON.stringify({
        pid: sleeper.pid,
        identity: "unverified",
        generation: "planted-live-owner",
        attached: true,
      }),
    );
    const secondFaux = fauxProvider({
      provider: "second-main",
      models: [{ id: "second-model" }],
    });
    const secondModels = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    secondModels.registerNativeProvider(secondFaux.provider);
    const secondServices = await sdk.createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: secondModels,
      settingsManager: sdk.SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [agents],
      },
    });
    second = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services: secondServices,
          sessionManager,
          model: secondFaux.getModel(),
        })),
        services: secondServices,
        diagnostics: secondServices.diagnostics,
      }),
      { cwd, agentDir, sessionManager: manager },
    );
    /** @type {unknown[]} */
    const secondErrors = [];
    await second.session.bindExtensions({
      mode: "print",
      onError: (error) => {
        secondErrors.push(error.error);
      },
    });
    assert.ok(
      secondErrors.some((error) => /Another live main is attached/.test(String(error))),
      "the second main's attach refuses the live foreign owner",
    );
    const planted = readValidated(AttachmentSchema, file);
    assert.equal(planted.pid, sleeper.pid, "the live owner's record survives the refusal");
    assert.equal(planted.generation, "planted-live-owner");
  } finally {
    await second?.dispose();
    sleeper.kill();
  }
}
