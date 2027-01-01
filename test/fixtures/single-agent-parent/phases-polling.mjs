import { watchArmed } from "../single-agent-watch-hints.mjs";
import { until } from "./process-observation.mjs";
import { AdmissionSchema, ExitSchema, readActorIdentity, readValidated } from "./records.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function commandPolling(fixture) {
  const {
    LaunchSchema,
    actorTicks,
    call,
    commandPolls,
    enqueue,
    firstRequest,
    lastRequest,
    requests,
    runDetails,
    runDir,
    settled,
    write,
  } = fixture;
  const first = await settled(
    await call(
      "delegate",
      { prompt: "POLL_LITERAL", model: "single-agent-fixture/literal-model" },
      "polling-launch",
    ),
  );
  const id = runDetails(first).id;
  assert.equal(runDetails(first).output?.text ?? "", "CHILD_LITERAL_RESULT:POLL_LITERAL");
  const directory = runDir(id);
  const base = path.dirname(directory);
  const launch = readValidated(LaunchSchema, path.join(directory, "launch.json"));
  const ids = Array.from({ length: 8 }, () =>
    enqueue(base, launch, { action: "steer", prompt: "x".repeat(4096) }),
  );
  const receipts = ids.map((command) => path.join(directory, "admissions", `${command}.json`));
  await until(
    () => receipts.every((file) => fs.existsSync(file)),
    "all eight native stale admissions published",
  );
  assert.ok(receipts.every((file) => readValidated(AdmissionSchema, file).state === "stale"));
  const frozen = receipts.map((file) => fs.readFileSync(file));
  const polls = () => commandPolls();
  const pid = firstRequest().pid;
  const ticks = () => actorTicks().filter((tick) => tick.pid === pid).length;
  const actorScans = () => polls().filter((poll) => poll.pid === pid).length;
  const readdir = mock.method(fs, "readdirSync");
  const ownerScans = () =>
    readdir.mock.calls.filter((record) => record.arguments[0] === base).length;
  syncBuiltinESMExports();
  // Idle reconciliation is change-driven: the actor keeps only its liveness tick.
  const settledTick = ticks();
  await until(() => ticks() > settledTick, "real actor liveness tick after admissions");
  const idle = { ticks: ticks(), actor: actorScans(), owner: ownerScans() };
  await until(() => ticks() >= idle.ticks + 3, "three more real actor liveness ticks");
  const pidTicks = actorTicks().filter((tick) => tick.pid === pid);
  assert.ok(pidTicks.length > 0, "the actor's command recovery tick is still running");
  assert.ok(
    pidTicks.every((tick) => tick.parentBirthReads === 0),
    "the actor does not launch ps for the owner of its live pipe",
  );
  const idleScans = {
    actorCommandScans: actorScans() - idle.actor,
    parentCompletionScans: ownerScans() - idle.owner,
  };
  readdir.mock.restore();
  syncBuiltinESMExports();
  console.log("idle reconciliation scans:", JSON.stringify(idleScans));
  assert.deepEqual(idleScans, { actorCommandScans: 0, parentCompletionScans: 0 });
  // Each new durable command must wake at least one real actor scan before its admission.
  const rescan = async (/** @type {number} */ count) => {
    for (let index = 0; index < count; index++) {
      const probe = enqueue(base, launch, { action: "steer", prompt: "PROBE" });
      await until(
        () => fs.existsSync(path.join(directory, "admissions", `${probe}.json`)),
        "a new command wakes a real actor scan",
      );
    }
  };
  const start = polls().length;
  await rescan(2);
  const warmPolls = polls().slice(start);
  const measured = warmPolls
    .flatMap((poll) => poll.reads)
    .filter((read) => ids.some((command) => read.file === `${command}.json`));
  const counters = measured.reduce(
    (/** @type {{ opens: number, bytes: number }} */ sum, read) => ({
      opens: sum.opens + (read.opens ?? 0),
      bytes: sum.bytes + (read.bytes ?? 0),
    }),
    { opens: 0, bytes: 0 },
  );
  console.log("post-admission command I/O:", JSON.stringify(counters));
  assert.deepEqual(counters, { opens: 0, bytes: 0 });
  const regular = receipts
    .filter((file) => !fs.lstatSync(file).isSymbolicLink())
    .map((file) => path.basename(file));
  assert.deepEqual(
    warmPolls.flatMap((poll) => poll.receiptLookups).filter((file) => regular.includes(file)),
    [],
    "a warm scan does not probe admitted receipts one at a time",
  );
  receipts.forEach((file, index) => {
    assert.deepEqual(fs.readFileSync(file), frozen[index]);
  });
  assert.deepEqual(
    requests().map((request) => request.prompt),
    ["POLL_LITERAL"],
  );
  assert.equal(
    fs.readFileSync(path.join(directory, "output.txt"), "utf8"),
    "CHILD_LITERAL_RESULT:POLL_LITERAL",
  );
  // A dangling fallback publication is receipt loss, not a directory-listing proof.
  // It must resume validation without reapplying a started command.
  const changed = path.join(directory, "commands", `${ids[0] ?? ""}.json`);
  /**
   * @param {number} from
   * @param {string} file
   * @param {number} [reader]
   */
  const fileReads = (from, file, reader) =>
    polls()
      .slice(from)
      .filter((poll) => reader === undefined || poll.pid === reader)
      .flatMap((poll) => poll.reads)
      .filter((read) => read.file === path.basename(file));
  let from = polls().length;
  const [receiptFile] = receipts;
  assert.ok(receiptFile !== undefined, "expected the first admission receipt");
  fs.unlinkSync(receiptFile);
  fs.symlinkSync(`${path.basename(receiptFile)}.missing.data`, receiptFile);
  await rescan(2);
  assert.ok(fileReads(from, changed).length >= 2, "missing receipt resumes body reads");
  assert.equal(fs.existsSync(receiptFile), false, "started set still suppresses readmission");
  fs.unlinkSync(receiptFile);
  fs.writeFileSync(receiptFile, frozen[0] ?? "");
  // A scan that read the receipt-less body may not have published yet; admitting a later
  // probe proves it finished, so it cannot pass for the first mutation's revalidation.
  await rescan(1);
  const mutate = async (/** @type {() => unknown} */ change) => {
    process.kill(pid, "SIGSTOP");
    await until(
      () =>
        spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" })
          .stdout.trim()
          .startsWith("T"),
      "native process is actually stopped before in-place mutation",
    );
    from = polls().length;
    try {
      change();
    } finally {
      process.kill(pid, "SIGCONT");
    }
    await until(
      () => fileReads(from, changed).some((read) => (read.bytes ?? 0) > 0),
      "changed admitted body is revalidated",
    );
    const next = polls().length;
    await rescan(2);
    assert.deepEqual(
      fileReads(next, changed),
      [],
      "revalidated admitted body becomes skippable again",
    );
  };
  const original = readValidated(AdmissionSchema, changed);
  const fixedTime = 1_700_000_000;
  await mutate(() => {
    write(changed, { ...original, prompt: "y".repeat(4096) });
    fs.utimesSync(changed, fixedTime, fixedTime);
  });
  await mutate(() => {
    const stat = fs.statSync(changed, { bigint: true });
    fs.writeFileSync(changed, JSON.stringify({ ...original, prompt: "z".repeat(4096) }) + "\n");
    fs.utimesSync(changed, fixedTime, fixedTime);
    const after = fs.statSync(changed, { bigint: true });
    assert.equal(after.ino, stat.ino, "in-place edit retains inode");
    assert.equal(after.size, stat.size);
    assert.equal(after.mtimeNs, stat.mtimeNs, "cached nanosecond mtime is exactly restored");
    assert.notEqual(after.ctimeNs, stat.ctimeNs, "ctime alone invalidates this edit");
    // An in-place edit does not change directory membership. Publish a real command to
    // exercise ctime validation on the next scan without relying on platform-specific hints.
    enqueue(base, launch, { action: "steer", prompt: "PROBE" });
  });
  await mutate(() => write(changed, { ...original, prompt: "short" }));
  await mutate(() => write(changed, { ...original, prompt: "long".repeat(4096) }));
  // A filename is not command identity: a changed body ID requires its own admission.
  const firstId = ids[0];
  assert.ok(firstId !== undefined, "expected an enqueued command id");
  const replacementId = (firstId[0] === "a" ? "b" : "a") + firstId.slice(1);
  assert.notEqual(replacementId, firstId);
  await mutate(() => write(changed, { ...original, id: replacementId }));
  const replacementReceipt = path.join(directory, "admissions", `${replacementId}.json`);
  assert.equal(readValidated(AdmissionSchema, replacementReceipt).state, "stale");

  // Real actor replacement starts with no validation metadata. A lost steer receipt is
  // readmitted stale; the unadmitted predecessor run stays suppressed by its successor.
  const actor = readActorIdentity(directory);
  process.kill(pid, "SIGKILL");
  await until(
    () => fs.existsSync(path.join(directory, `exit-${actor.token}.json`)),
    "native launcher witnesses actor death",
  );
  fs.unlinkSync(receipts[1] ?? "");
  fs.unlinkSync(path.join(directory, "admissions", `${id}.json`));
  from = polls().length;
  const cold = await settled(
    await call(
      "agent_runs",
      { action: "continue", id, prompt: "POLL_COLD_LITERAL" },
      "polling-cold",
    ),
  );
  assert.equal(runDetails(cold).output?.text ?? "", "CHILD_LITERAL_RESULT:POLL_COLD_LITERAL");
  const coldPid = lastRequest().pid;
  assert.notEqual(coldPid, pid);
  await until(
    () =>
      ids.every(
        (command) =>
          fileReads(from, path.join(directory, "commands", `${command}.json`), coldPid).length > 0,
      ),
    "cold actor validates every retained body before skipping",
  );
  const regularAfterRestart = regular.filter((file) => file !== path.basename(receipts[1] ?? ""));
  if (!fs.lstatSync(replacementReceipt).isSymbolicLink()) {
    regularAfterRestart.push(path.basename(replacementReceipt));
  }
  assert.deepEqual(
    polls()
      .slice(from)
      .filter((poll) => poll.pid === coldPid)
      .flatMap((poll) => poll.receiptLookups)
      .filter((file) => regularAfterRestart.includes(file)),
    [],
    "the replacement actor does not send validated, admitted commands through individual lookups",
  );
  assert.equal(readValidated(AdmissionSchema, receipts[1] ?? "").state, "stale");
  assert.equal(
    fs.existsSync(path.join(directory, "admissions", `${id}.json`)),
    false,
    "successor suppresses predecessor without inventing admission",
  );
  assert.deepEqual(
    requests().map((request) => request.prompt),
    ["POLL_LITERAL", "POLL_COLD_LITERAL"],
  );
  assert.equal(
    fs.readFileSync(path.join(directory, "output.txt"), "utf8"),
    "CHILD_LITERAL_RESULT:POLL_LITERAL",
  );
  // Even a retained admitted file must still fail validation when its body changes.
  const coldActor = readActorIdentity(directory);
  write(changed, { ...original, action: "invalid-action" });
  await until(
    () => fs.existsSync(path.join(directory, `exit-${coldActor.token}.json`)),
    "schema-invalid admitted replacement fails the real actor",
  );
  assert.equal(
    readValidated(ExitSchema, path.join(directory, `exit-${coldActor.token}.json`)).code,
    1,
  );
}

/** @param {Fixture} fixture */
export async function droppedHints(fixture) {
  const { call, requestFor, requests, root, runDetails, runDir, settled } = fixture;
  const prompt = "HOLD:dropped";
  const launched = await call(
    "delegate",
    { prompt, model: "single-agent-fixture/literal-model" },
    "dropped-launch",
  );
  const id = runDetails(launched).id;
  const directory = runDir(id);
  const inbox = path.join(directory, "commands");
  await until(() => requests().some((request) => request.prompt === prompt), "child holds result");
  const pid = requestFor(prompt).pid;
  const resultFile = path.join(directory, "result.json");
  await until(
    () => watchArmed(root, process.pid, directory, resultFile) && watchArmed(root, pid, inbox),
    "the muted parent result and resident actor inbox watches are actually armed",
  );
  assert.equal(fs.existsSync(resultFile), false);
  // Canonical completion is observed passively, without an inventory or inspect call.
  fs.writeFileSync(path.join(root, "release-dropped"), "");
  const first = await settled(
    launched,
    "a completion whose change notification was lost still reaches the idle parent",
  );
  assert.equal(runDetails(first).output?.text ?? "", `CHILD_LITERAL_RESULT:${prompt}`);
  const continued = await call(
    "agent_runs",
    { action: "continue", id, prompt: "DROPPED_CONTINUE_LITERAL" },
    "dropped-continue",
  );
  const next = await settled(
    continued,
    "the live actor admits a command whose change notification was lost",
  );
  const continuedId = runDetails(continued).id;
  assert.equal(
    readValidated(AdmissionSchema, path.join(directory, "admissions", `${continuedId}.json`)).state,
    "accepted",
    "the muted inbox admitted the real continuation",
  );
  assert.equal(
    runDetails(next).output?.text ?? "",
    "CHILD_LITERAL_RESULT:DROPPED_CONTINUE_LITERAL",
  );
  assert.deepEqual(
    requests().map((request) => request.prompt),
    [prompt, "DROPPED_CONTINUE_LITERAL"],
  );
  assert.equal(new Set(requests().map((request) => request.pid)).size, 1, "same live actor");
}
