import { hasErrorCode, isRecord, isUnknownArray } from "../../../src/shared/unknown.ts";
import { nextBirthSecond, processView, until } from "./process-observation.mjs";
import {
  ActorIdentitySchema,
  AdmissionSchema,
  CommandRecordSchema,
  PhysicalEntrySchema,
  ReadySchema,
  ShellRecordSchema,
  SuccessorSchema,
  currentRunId,
  isCompletionIdentity,
  parseValidated,
  publishedFiles,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

// Another user's live PID answers the non-signaling probe with EPERM.
/** @param {number} pid */
function deniedProbe(pid) {
  try {
    process.kill(pid, 0);
    return;
  } catch (error) {
    return isRecord(error) && typeof error["code"] === "string" ? error["code"] : undefined;
  }
}

function findPermissionDeniedPid() {
  const getuid = process.getuid;
  assert.ok(getuid !== undefined, "expected a unix uid");
  const deniedPid = spawnSync("ps", ["-A", "-o", "pid=", "-o", "uid="], { encoding: "utf8" })
    .stdout.trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    // PID 1 is excluded.
    .find(([pid = -1, uid = -1]) => pid > 1 && uid !== getuid() && deniedProbe(pid) === "EPERM")
    ?.at(0);
  if (deniedPid === undefined) {
    const superuser = getuid() === 0;
    assert.ok(superuser || process.platform !== "darwin", "macOS users always see root daemons");
    console.error(
      `Skipped permission-denied shell claims: ${superuser ? "root may signal every PID" : "no live PID owned by another user is visible"}.`,
    );
  } else if (process.platform !== "darwin") {
    console.error(
      `Skipped permission-denied birth proof on ${process.platform}: replacement is proven from native identity or clock, not the claim's write time; only the unverified refusal is checked.`,
    );
  }
  return deniedPid;
}

/**
 * @param {string} file
 * @param {import("@earendil-works/pi-schema").Static<typeof ShellRecordSchema>} shell
 * @param {number} pid
 */
function publishPrebirthClaim(file, shell, pid) {
  // ps elapsed age, not the controller's lstart reader, dates the foreign PID's birth.
  const age = spawnSync("ps", ["-p", String(pid), "-o", "etime="], {
    encoding: "utf8",
  }).stdout.trim();
  assert.match(age, /^(\d+-)?(\d+:)?\d+:\d+$/);
  const [days, clock] = age.includes("-") ? age.split("-") : ["0", age];
  const [seconds = 0, minutes = 0, hours = 0] = (clock ?? "0:0:0").split(":").map(Number).reverse();
  const born = Date.now() - ((Number(days) * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
  // The claim was published a minute before that birth, as one written before a reboot.
  fs.writeFileSync(file, JSON.stringify({ ...shell, pid }));
  fs.utimesSync(file, new Date(born - 60_000), new Date(born - 60_000));
}

/** @param {Fixture} fixture */
export async function coldActorStop(fixture) {
  const { LaunchSchema, call, requests, root, runDetails, runDir, sdk, seed, settled } = fixture;
  const runId = seed?.runId;
  const directory = runDir(currentRunId(runId));
  const processFile = path.join(directory, "actor.lock/process.json");
  const identity = readValidated(ActorIdentitySchema, processFile);
  const actorPublishedAt = fs.statSync(processFile).mtime;
  const ledger = path.join(directory, "shells", identity.token);
  const recordFile = path.join(ledger, publishedFiles(ledger)[0] ?? "");
  const shell = readValidated(ShellRecordSchema, recordFile);
  const publishedAt = fs.statSync(recordFile).mtime;
  const deniedPid = findPermissionDeniedPid();
  const birthProof = deniedPid !== undefined && process.platform === "darwin";
  const prompt = "RECOVER_QUEUED_SHELL_CONTINUATION";
  const blocked = await call(
    "agent_runs",
    { action: "continue", id: currentRunId(runId), prompt },
    "continue-before-orphan-stop",
  );
  assert.equal(blocked.isError, true, JSON.stringify(blocked));
  assert.match(JSON.stringify(blocked.content), /Owned native shell work remains live/);
  const pending = readValidated(SuccessorSchema, path.join(directory, "successor.json")).id;
  const pendingFiles = [
    path.join(runDir(pending), "launch.json"),
    path.join(directory, "commands", `${pending}.json`),
  ];
  const queued = pendingFiles.map((file) => fs.readFileSync(file));
  assert.equal(readValidated(CommandRecordSchema, pendingFiles[0] ?? "").prompt, prompt);
  assert.equal(fs.existsSync(path.join(directory, "admissions", `${pending}.json`)), false);
  const stillBlocked = await call(
    "agent_runs",
    { action: "continue", id: currentRunId(runId), prompt },
    "retry-while-orphan-shell-is-live",
  );
  assert.equal(stillBlocked.isError, true, JSON.stringify(stillBlocked));
  assert.match(JSON.stringify(stillBlocked.content), /Owned native shell work remains live/);
  const commands = () => publishedFiles(path.join(directory, "commands")).length;
  const beforeCommands = commands();
  await nextBirthSecond();
  const bystander = spawn(
    process.execPath,
    [
      "-e",
      `const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(path.join(root, "bystander-heartbeat"))},'tick'),10);`,
    ],
    { stdio: "ignore" },
  );
  const stale = path.join(ledger, "reused-pid.json");
  const foreign = path.join(ledger, "permission-denied-pid.json");
  try {
    await until(() => fs.existsSync(path.join(root, "bystander-heartbeat")), "bystander ready");
    const beat = path.join(root, "bystander-heartbeat");
    const survives = async (/** @type {string} */ why) => {
      const size = fs.statSync(beat).size;
      await until(() => fs.statSync(beat).size > size, why);
    };
    try {
      fs.writeFileSync(processFile, JSON.stringify({ ...identity, pid: bystander.pid }));
      fs.utimesSync(processFile, actorPublishedAt, actorPublishedAt);
      const reusedActorContinue = await call(
        "agent_runs",
        { action: "continue", id: currentRunId(runId), prompt },
        "reused-actor-pid-cannot-mask-owned-shell",
      );
      assert.equal(reusedActorContinue.isError, true, JSON.stringify(reusedActorContinue));
      assert.match(
        JSON.stringify(reusedActorContinue.content),
        /Owned native shell work remains live/,
      );
      assert.equal(commands(), beforeCommands);
      await survives("reused actor PID survives the processed continuation refusal");
    } finally {
      fs.writeFileSync(processFile, JSON.stringify(identity));
      fs.utimesSync(processFile, actorPublishedAt, actorPublishedAt);
    }
    assert.ok(bystander.pid !== undefined, "expected a bystander pid");
    const view = processView(bystander.pid);
    assert.notEqual(view.group, bystander.pid, "bystander is not a group leader");
    assert.notEqual(view.birth, processView(shell.pid).birth, "bystander has a different birth");
    assert.notEqual(processView(process.pid).group, process.pid, "parent is not a group leader");
    async function refuseAmbiguousClaims() {
      for (const [index, mutation] of [
        { ...shell, identity: "wrong process birth" },
        { ...shell, identity: "unverified" },
        { ...shell, token: "foreign actor generation" },
        // Legacy or incomparable Android clocks cannot disprove this live bystander's claim.
        ...(process.platform === "android"
          ? [
              { ...shell, pid: bystander.pid, clock: undefined },
              {
                ...shell,
                pid: bystander.pid,
                clock: { ...shell.clock, namespace: "time:[0]" },
              },
            ]
          : []),
        // This live nonleader predates the rewritten claim, so macOS cannot disprove it.
        ...(process.platform === "darwin" ? [{ ...shell, pid: process.pid }] : []),
        // Another user's PID stays unproven when unverified, or when written after it was seen live.
        ...(deniedPid === undefined ? [] : [{ ...shell, pid: deniedPid, identity: "unverified" }]),
        ...(birthProof ? [{ ...shell, pid: deniedPid }] : []),
      ].entries()) {
        fs.writeFileSync(recordFile, JSON.stringify(mutation));
        // Every denial follows the actual controller processing the corrupted ledger.
        const denied = await call(
          "agent_runs",
          { action: "stop", id: currentRunId(runId) },
          `bad-shell-${index}`,
        );
        assert.equal(denied.isError, true, JSON.stringify(denied));
        const unproven =
          mutation.pid === deniedPid
            ? /Actor liveness is ambiguous; no stop was sent/
            : /Cannot verify actor process identity/;
        assert.match(
          JSON.stringify(denied.content),
          mutation.token === shell.token ? unproven : /Foreign or missing native shell identity/,
        );
        assert.ok(seed !== undefined && seed.family !== undefined, "expected a shell family");
        process.kill(seed.family.pid, 0);
        process.kill(seed.family.descendant, 0);
        process.kill(bystander.pid ?? -1, 0);
        assert.equal(commands(), beforeCommands);
      }
    }
    await refuseAmbiguousClaims();
    // A shell PID now held by a different-birth non-leader proves that claim's shell is gone.
    fs.writeFileSync(stale, JSON.stringify({ ...shell, pid: bystander.pid }));
    // The stale claim keeps the shell's publication time, which precedes the bystander's birth.
    fs.utimesSync(stale, publishedAt, publishedAt);
    const staleBytes = fs.readFileSync(stale);
    if (birthProof) {
      publishPrebirthClaim(foreign, shell, deniedPid);
    }
    const foreignBytes = birthProof ? fs.readFileSync(foreign) : undefined;
    fs.writeFileSync(recordFile, JSON.stringify(shell));
    const stopped = await call(
      "agent_runs",
      { action: "stop", id: currentRunId(runId) },
      "orphan-stop",
    );
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
    assert.equal(
      runDetails(stopped).stopRequest,
      undefined,
      "dead actor cannot read a stop command",
    );
    assert.equal(runDetails(stopped).stopAcknowledged, false);
    assert.equal(runDetails(stopped).completed, false);
    assert.equal(runDetails(stopped).process?.exitKnown, false);
    const dead = (/** @type {number} */ pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    };
    await until(
      () => [shell.pid, seed?.family?.pid ?? -1, seed?.family?.descendant ?? -1].every(dead),
      "cold Stop kills actual orphan shell group",
    );
    if (birthProof) {
      assert.equal(deniedProbe(deniedPid), "EPERM", "birth proof, not exit, released the claim");
    }
    assert.equal(commands(), beforeCommands);
    assert.equal(fs.existsSync(path.join(directory, "stop-acknowledged.json")), false);
    assert.equal(fs.existsSync(path.join(directory, "result.json")), false);
    await survives("unrelated process survives completed cold Stop");
    const reused = await call(
      "agent_runs",
      { action: "stop", id: currentRunId(runId) },
      "stale-only-stop",
    );
    assert.equal(reused.isError, false, JSON.stringify(reused));
    assert.equal(runDetails(reused).stopRequest, undefined);
    assert.match(runDetails(reused).note ?? "", /No matching live actor or owned shell/);
    await survives("reused PID survives Stop of its stale claim");
    const distinct = await call(
      "agent_runs",
      { action: "continue", id: currentRunId(runId), prompt: "DO_NOT_REPLACE_QUEUED_PROMPT" },
      "refuse-distinct-prompt-after-orphan-stop",
    );
    assert.equal(distinct.isError, true, JSON.stringify(distinct));
    assert.match(JSON.stringify(distinct.content), /awaiting native admission.*retry/i);
    const retryWithout = async (/** @type {string} */ file, /** @type {RegExp} */ expected) => {
      const held = `${file}.held`;
      fs.renameSync(file, held);
      try {
        // Remove actual published ownership/command evidence, never invent a receipt.
        const refused = await call(
          "agent_runs",
          { action: "continue", id: pending, prompt },
          `retry-without-${path.basename(file)}`,
        );
        assert.equal(refused.isError, true, JSON.stringify(refused));
        assert.match(JSON.stringify(refused.content), expected);
        assert.equal(fs.existsSync(path.join(directory, "admissions", `${pending}.json`)), false);
      } finally {
        fs.renameSync(held, file);
      }
    };
    /** @type {[string | undefined, RegExp][]} */
    const retries = [
      [pendingFiles[1], /awaiting native admission.*retry/i],
      [processFile, /Actor launch is ambiguous/],
    ];
    for (const [file, expected] of retries) {
      await retryWithout(file ?? "", expected);
    }
    const recovered = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: currentRunId(runId), prompt },
        "retry-queued-prompt-after-orphan-stop",
      ),
    );
    assert.equal(recovered.isError, false, JSON.stringify(recovered));
    assert.equal(runDetails(recovered).id, pending, "retry resumes the same durable run");
    assert.equal(runDetails(recovered).result?.status, "completed");
    assert.equal(runDetails(recovered).output?.text ?? "", `CHILD_LITERAL_RESULT:${prompt}`);
    assert.equal(
      runDetails(recovered).sessionFile,
      readValidated(LaunchSchema, pendingFiles[0] ?? "").sessionFile,
    );
    assert.deepEqual(
      pendingFiles.map((file) => fs.readFileSync(file)),
      queued,
    );
    assert.equal(commands(), beforeCommands, "retry does not enqueue another execution");
    assert.equal(fs.existsSync(path.join(runDir(pending), "successor.json")), false);
    assert.equal(fs.existsSync(path.join(directory, "result.json")), false);
    assert.equal(
      readValidated(AdmissionSchema, path.join(directory, "admissions", `${pending}.json`)).runId,
      pending,
      "the actual replacement actor admits the saved command",
    );
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["BASH_HOLD_LITERAL", prompt],
      "the first prompt is neither lost nor replayed and distinct retries never execute",
    );
    const journal = sdk.SessionManager.open(runDetails(recovered).sessionFile ?? "");
    assert.equal(
      journal
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes(prompt),
        ).length,
      1,
      "exactly one recovered prompt reaches the real native journal",
    );
    assert.deepEqual(fs.readFileSync(stale), staleBytes, "stale claim did not block continuation");
    if (birthProof) {
      assert.deepEqual(fs.readFileSync(foreign), foreignBytes, "foreign claim did not block");
      assert.equal(deniedProbe(deniedPid), "EPERM", "the permission-denied PID stayed live");
    }
    assert.equal(fs.existsSync(recordFile), false, "handoff pruned the dead orphan shell witness");
    await survives("reused PID survives the continuation");
  } finally {
    fs.rmSync(stale, { force: true });
    fs.rmSync(foreign, { force: true });
    if (fs.existsSync(recordFile)) {
      fs.writeFileSync(recordFile, JSON.stringify(shell));
    }
    assert.ok(bystander.pid !== undefined, "expected the bystander pid");
    process.kill(bystander.pid, "SIGKILL");
  }
}

/** @param {Fixture} fixture */
export async function coldContinue(fixture) {
  const { LaunchSchema, call, requestFor, requests, runDetails, runDir, seed, settled } = fixture;
  const receipt = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: seed?.runId ?? "", prompt: "COLD_FROZEN_LITERAL" },
      "cold-continue",
    ),
  );
  assert.equal(receipt.isError, false, JSON.stringify(receipt));
  const saved = readValidated(LaunchSchema, path.join(runDir(seed?.runId ?? ""), "launch.json"));
  assert.equal(runDetails(receipt).sessionFile, saved.sessionFile);
  assert.equal(runDetails(receipt).thinking, "high");
  assert.equal(runDetails(receipt).model, "single-agent-fixture/literal-model");
  const observed = requestFor("COLD_FROZEN_LITERAL");
  assert.notEqual(observed.pid, seed?.childPid);
  assert.match(JSON.stringify(observed.context), /EXACT untouched prompt Ω/);
  const startsBefore = new Set(requests().map((request) => request.pid)).size;
  fs.renameSync(saved.sessionFile, `${saved.sessionFile}.held`);
  try {
    const denied = await call(
      "agent_runs",
      { action: "continue", id: runDetails(receipt).id, prompt: "MUST_NOT_START_LITERAL" },
      "missing-session",
    );
    assert.equal(denied.isError, true);
    assert.equal(new Set(requests().map((request) => request.pid)).size, startsBefore);
  } finally {
    fs.renameSync(`${saved.sessionFile}.held`, saved.sessionFile);
  }
  const savedLaunch = path.join(runDir(runDetails(receipt).id), "launch.json");
  fs.renameSync(savedLaunch, savedLaunch + ".held");
  try {
    const denied = await call(
      "agent_runs",
      { action: "continue", id: runDetails(receipt).id, prompt: "MUST_NOT_START_LITERAL" },
      "missing-launch",
    );
    assert.equal(denied.isError, true);
    assert.equal(new Set(requests().map((request) => request.pid)).size, startsBefore);
  } finally {
    fs.renameSync(savedLaunch + ".held", savedLaunch);
  }
}

/** @param {Fixture} fixture */
export async function parallelColdContinue(fixture) {
  const {
    LaunchSchema,
    call,
    faux,
    fauxAssistantMessage,
    firstRequest,
    nativeStarts,
    requests,
    resultEntries,
    root,
    runDetails,
    runDir,
    session,
    settled,
  } = fixture;
  const initial = await settled(
    await call(
      "delegate",
      {
        prompt: "PARALLEL_SEED_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "parallel-seed",
    ),
  );
  assert.equal(initial.isError, false, JSON.stringify(initial));
  const original = runDetails(initial).id;
  const oldPid = firstRequest().pid;
  const oldIdentity = readValidated(
    ActorIdentitySchema,
    path.join(runDir(original), "actor.lock/process.json"),
  );
  process.kill(oldPid, "SIGKILL");
  await until(() => {
    try {
      process.kill(oldPid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  }, "prior actor actually exits before concurrent native continuations");
  await until(
    () => fs.existsSync(path.join(runDir(original), `exit-${oldIdentity.token}.json`)),
    "actual attached main process publishes the observed actor exit",
  );
  const exited = await call(
    "agent_runs",
    { action: "inspect", id: original },
    "known-process-exit",
  );
  assert.equal(runDetails(exited).process?.exitKnown, true);
  assert.equal(runDetails(exited).process?.exit?.pid, oldPid);
  assert.equal(runDetails(exited).process?.exit?.code, null);
  assert.equal(runDetails(exited).process?.exit?.signal, "SIGKILL");
  assert.equal(
    runDetails(exited).result?.status,
    "completed",
    "process exit is independent of the canonical workflow result",
  );
  const spawnActor = mock.method(childProcess, "spawn");
  const replacements = () =>
    spawnActor.mock.calls.flatMap((record) => {
      const child = record.result;
      // Native spawn also accepts options as its second argument, or no second argument.
      /** @type {unknown} */
      const args = record.arguments[1];
      return isUnknownArray(args) &&
        typeof args[0] === "string" &&
        args[0].endsWith("/agent/runner.js") &&
        child !== undefined
        ? [child]
        : [];
    });
  syncBuiltinESMExports();
  try {
    const ids = ["parallel-continue-one", "parallel-continue-two"];
    const prompts = ["HOLD:parallelfirst", "PARALLEL_SECOND_DISTINCT_LITERAL"];
    faux.setResponses([
      fauxAssistantMessage(
        ids.map((id, index) => ({
          type: "toolCall",
          id,
          name: "agent_runs",
          arguments: { action: "continue", id: original, prompt: prompts[index] ?? "" },
        })),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("PARALLEL_NATIVE_BATCH_COMPLETE"),
    ]);
    await session.prompt("Run two cold continuations in the same native parallel tool batch");
    await session.waitForIdle();
    const receipts = ids.map((id) => {
      assert.equal(resultEntries(id).length, 1);
      const [found] = resultEntries(id);
      assert.ok(found !== undefined, `expected the tool result for ${id}`);
      return found.message;
    });
    const [firstReceipt, secondReceipt] = receipts;
    assert.ok(firstReceipt !== undefined && secondReceipt !== undefined, "expected both receipts");
    assert.equal(firstReceipt.isError, false, JSON.stringify(firstReceipt));
    assert.equal(
      isCompletionIdentity(firstReceipt.details) ? firstReceipt.details.receipt : undefined,
      "continuation",
    );
    assert.equal(
      secondReceipt.isError,
      true,
      "a pending native admission must not accept and discard a distinct prompt",
    );
    assert.match(JSON.stringify(secondReceipt.content), /awaiting native admission.*retry/i);
    await until(
      () =>
        replacements().every((child) => nativeStarts().some((entry) => entry.pid === child.pid)),
      "every actually spawned replacement reaches native SDK session startup",
    );
    const owners = new Set(
      nativeStarts()
        .filter(
          (entry) => entry.sessionId === runDetails(initial).sessionId && entry.pid !== oldPid,
        )
        .map((entry) => entry.pid),
    );
    assert.equal(
      owners.size,
      1,
      "parallel native calls acquire exactly one native actor owner per journal",
    );
    assert.equal(replacements().length, 1, "exactly one replacement process was actually spawned");
    await until(
      () => requests().some((r) => r.prompt === prompts[0]),
      "replacement actor actually starts tracked work",
    );
    const first = readValidated(SuccessorSchema, path.join(runDir(original), "successor.json")).id;
    assert.equal(
      first,
      isCompletionIdentity(firstReceipt.details) ? firstReceipt.details.id : undefined,
      "the only accepted successor claim remains canonical",
    );
    const launch = readValidated(LaunchSchema, path.join(runDir(first), "launch.json"));
    assert.equal(launch.id, first);
    assert.equal(launch.sessionFile, runDetails(initial).sessionFile);
    assert.equal(launch.prompt, prompts[0]);
    assert.equal(
      fs.existsSync(path.join(runDir(first), "successor.json")),
      false,
      "pending work was not superseded",
    );
    assert.equal(requests().filter((r) => r.prompt === prompts[1]).length, 0);
    const identity = readValidated(
      ActorIdentitySchema,
      path.join(runDir(original), "actor.lock/process.json"),
    );
    const ready = readValidated(ReadySchema, path.join(runDir(original), "ready.json"));
    assert.equal(identity.pid, replacements()[0]?.pid);
    assert.equal(ready.pid, identity.pid);
    assert.equal(ready.token, identity.token);
    assert.notEqual(identity.pid, oldPid);
    fs.writeFileSync(path.join(root, "release-parallelfirst"), "release");
    const outcome = await settled(first);
    assert.equal(outcome.isError, false, JSON.stringify(outcome));
    assert.equal(runDetails(outcome).id, first);
    assert.equal(
      runDetails(outcome).result?.status,
      "completed",
      "accepted B does not remain permanently pending",
    );
    assert.equal(
      runDetails(outcome).output?.text ?? "",
      `CHILD_LITERAL_RESULT:${prompts[0] ?? ""}`,
    );
    const observed = requests().filter((r) => r.prompt === prompts[0]);
    assert.equal(observed.length, 1);
    assert.equal(observed[0]?.pid, identity.pid);
    assert.equal(
      nativeStarts().find((entry) => entry.pid === (observed[0]?.pid ?? -1))?.sessionId,
      runDetails(initial).sessionId,
    );
    async function retryDistinctPrompt() {
      const names = ["launch.json", "result.json", "output.txt"];
      const frozen = names.map((name) => fs.readFileSync(path.join(runDir(first), name)));
      const retry = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: original,
            prompt: prompts[1] ?? "",
          },
          "retry-distinct-parallel-prompt",
        ),
      );
      assert.equal(retry.isError, false, JSON.stringify(retry));
      assert.equal(
        runDetails(retry).output?.text ?? "",
        `CHILD_LITERAL_RESULT:${prompts[1] ?? ""}`,
      );
      assert.equal(runDetails(retry).sessionFile, runDetails(initial).sessionFile);
      assert.equal(
        readValidated(SuccessorSchema, path.join(runDir(first), "successor.json")).id,
        runDetails(retry).id,
      );
      assert.equal(replacements().length, 1, "explicit retry keeps the same native actor owner");
      assert.deepEqual(
        requests()
          .filter((r) => r.prompt !== undefined && prompts.includes(r.prompt))
          .map((r) => [r.prompt, r.pid]),
        [
          [prompts[0], identity.pid],
          [prompts[1], identity.pid],
        ],
        "each distinct accepted invocation executes exactly once; rejected intent executes only after explicit retry",
      );
      names.forEach((name, index) => {
        assert.deepEqual(fs.readFileSync(path.join(runDir(first), name)), frozen[index]);
      });
      const physical = fs
        .readFileSync(runDetails(initial).sessionFile ?? "", "utf8")
        .trim()
        .split("\n")
        .map((text) => parseValidated(PhysicalEntrySchema, text));
      assert.equal(physical.filter((entry) => entry.type === "session").length, 1);
      assert.equal(
        physical.filter((entry) => entry.id === runDetails(outcome).result?.terminalEntryId).length,
        1,
      );
    }
    await retryDistinctPrompt();
  } finally {
    spawnActor.mock.restore();
    syncBuiltinESMExports();
    fs.writeFileSync(path.join(root, "release-parallelfirst"), "release");
    await Promise.all(
      replacements().map((child) => {
        /** @type {{ promise: Promise<void>, resolve: () => void }} */
        const childExited = Promise.withResolvers();
        if (child.exitCode !== null || child.signalCode !== null) {
          childExited.resolve();
          return childExited.promise;
        }
        child.ref();
        child.once("exit", () => childExited.resolve());
        child.kill("SIGTERM");
        return childExited.promise;
      }),
    );
  }
}
