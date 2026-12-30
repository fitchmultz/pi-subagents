import { hasErrorCode } from "../../../src/shared/unknown.ts";
import { killActorLeavingNativeShell } from "../../support/actor-death.ts";
import { killIfPresent } from "../../support/cleanup.ts";
import { nextBirthSecond, processView, until } from "./process-observation.mjs";
import {
  ActorIdentitySchema,
  CommandRecordSchema,
  FamilySchema,
  ResultSchema,
  SeedSchema,
  SettingsSchema,
  ShellRecordSchema,
  currentRunId,
  isCompletionIdentity,
  publishedFiles,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
async function assertLocalActorAcrossReload(fixture, /** @type {string} */ id) {
  const {
    AttachmentSchema,
    actorTicks,
    firstRequest,
    runDetails,
    runDir,
    runsDetails,
    runsTool,
    session,
    write,
  } = fixture;
  const pid = firstRequest().pid;
  const processFile = path.join(runDir(id), "actor.lock/process.json");
  const claim = readValidated(ActorIdentitySchema, processFile);
  const attachmentFile = path.join(path.dirname(runDir(id)), "attachment.json");
  const oldAttachment = readValidated(AttachmentSchema, attachmentFile);
  await until(
    () => actorTicks().some((tick) => tick.pid === pid),
    "the actor has checked the parent and its periodic check clock is now held",
  );
  await session.reload();
  const currentAttachment = readValidated(AttachmentSchema, attachmentFile);
  assert.notEqual(currentAttachment.generation, oldAttachment.generation);
  assert.equal(currentAttachment.pid, oldAttachment.pid);
  assert.equal(typeof oldAttachment.lifetime, "string");
  assert.equal(currentAttachment.lifetime, oldAttachment.lifetime);

  const probes = mock.method(process, "kill");
  try {
    const signal = new AbortController().signal;
    const inspect = await runsTool().execute(
      "reload-inspect",
      { action: "inspect", id: id },
      signal,
    );
    const listed = await runsTool().execute("reload-list", { action: "list" }, signal);
    assert.equal(runDetails(inspect).process?.live, true);
    assert.equal(runsDetails(listed).runs.find((run) => run.id === id)?.status, "running");
    const birthProbes = () =>
      probes.mock.calls.filter(({ arguments: [target, kind] }) => target === pid && kind === 0)
        .length;
    assert.equal(birthProbes(), 0, "list and inspect reuse the local handle across reload");

    // The same PID under a different actor generation must use native birth verification.
    try {
      write(processFile, { ...claim, token: "different-generation" });
      const other = await runsTool().execute("other-generation", { action: "list" }, signal);
      assert.equal(runsDetails(other).runs.find((run) => run.id === id)?.status, "running");
      assert.ok(birthProbes() > 0, "a different token does not inherit a handle verdict");
    } finally {
      write(processFile, claim);
    }
  } finally {
    probes.mock.restore();
  }
}

/** @param {Fixture} fixture */
export async function bashBeforeRegistration(fixture) {
  const { agentDir, call, firstRequest, root, runDetails, runDir, runsDetails, settled } = fixture;
  const prefixReady = path.join(root, "prefix-shell.pid"),
    release = path.join(root, "release-prefix");
  fs.writeFileSync(
    path.join(root, "ticker.mjs"),
    `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(path.join(root, "original-work-started"))},'started');setInterval(()=>{},1000);`,
  );
  const file = path.join(agentDir, "settings.json"),
    configured = readValidated(SettingsSchema, file);
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...configured,
      shellCommandPrefix: `echo $$ > ${JSON.stringify(prefixReady)}; while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.01; done;`,
    }),
  );
  const launched = await call(
    "delegate",
    {
      prompt: "BASH_HOLD_LITERAL",
      model: "single-agent-fixture/literal-model",
    },
    "prefix-held-launch",
  );
  const id = runDetails(launched).id;
  await until(() => fs.existsSync(prefixReady), "actual native shell enters configured prefix");
  const pid = Number(fs.readFileSync(prefixReady, "utf8"));
  const actorPid = firstRequest().pid;
  process.kill(actorPid, "SIGKILL");
  const dead = (/** @type {number} */ target) => {
    try {
      process.kill(target, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  };
  await until(() => dead(actorPid), "actor actually dies before recorder execution");
  try {
    fs.writeFileSync(release, "release");
    await until(() => dead(pid), "unregistered shell refuses original work after owner crash");
    assert.equal(fs.existsSync(path.join(root, "original-work-started")), false);
    assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
  } finally {
    if (!dead(pid)) {
      killIfPresent(-pid);
    }
  }
  const continued = await settled(
    await call(
      "agent_runs",
      { action: "continue", id, prompt: "AFTER_NATIVE_ACTOR_CRASH" },
      "continue-crashed-actor",
    ),
  );
  assert.equal(continued.isError, false, JSON.stringify(continued));
  assert.equal(runDetails(continued).status, "completed");
  assert.notEqual(runDetails(continued).id, id);
  const interrupted = await call(
    "agent_runs",
    { action: "inspect", id },
    "inspect-superseded-interrupted-run",
  );
  assert.equal(runDetails(interrupted).process?.live, true, "replacement remains messageable");
  assert.equal(
    runDetails(interrupted).status,
    "interrupted",
    "replacement actor liveness must not resurrect an unfinished predecessor",
  );
  assert.equal(runDetails(interrupted).completed, false, "no predecessor result was fabricated");
  const inventory = await call("agent_runs", { action: "list" }, "list-after-actor-crash");
  assert.equal(runsDetails(inventory).runs.find((run) => run.id === id)?.status, "interrupted");
  assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
}

/** @param {Fixture} fixture */
export async function bash(fixture) {
  const {
    AttachmentSchema,
    LaunchSchema,
    call,
    ensureActor,
    firstRequest,
    manager,
    phase,
    root,
    runDetails,
    runDir,
    runtime,
    seedFile,
  } = fixture;
  const zone = process.env["TZ"];
  if (phase === "bash-shutdown-timezone") {
    // Only this fixture process and its children record identities in another zone.
    process.env["TZ"] = "UTC0";
  }
  fs.writeFileSync(
    path.join(root, "ticker.mjs"),
    `import fs from 'node:fs'; import {spawn} from 'node:child_process';\nconst root=${JSON.stringify(root)}; if(!process.argv.includes('--descendant')) { const child=spawn(process.execPath,[process.argv[1],'--descendant'],{stdio:'ignore'}); fs.writeFileSync(root+'/shell-family.json.tmp',JSON.stringify({pid:process.pid,descendant:child.pid})); fs.renameSync(root+'/shell-family.json.tmp',root+'/shell-family.json'); }\nfs.writeFileSync(root+'/heartbeat-'+process.pid,'ready'); setInterval(()=>fs.appendFileSync(root+'/heartbeat-'+process.pid,'tick\\n'),20);`,
  );
  const receipt = await call(
    "delegate",
    { prompt: "BASH_HOLD_LITERAL", model: "single-agent-fixture/literal-model" },
    "bash-launch",
  );
  assert.equal(receipt.isError, false);
  const runId = runDetails(receipt).id;
  await until(
    () => fs.existsSync(path.join(root, "shell-family.json")),
    "native bash launches real owned shell family",
  );
  const family = readValidated(FamilySchema, path.join(root, "shell-family.json"));
  await until(
    () =>
      [family.pid, family.descendant].every((pid) =>
        fs.existsSync(path.join(root, `heartbeat-${pid}`)),
      ),
    "both real shell descendants publish readiness",
  );
  fs.writeFileSync(
    seedFile,
    JSON.stringify({
      runId,
      sessionFile: manager.getSessionFile(),
      sessionId: manager.getSessionId(),
      pid: process.pid,
      childPid: firstRequest().pid,
      family,
    }),
  );
  if (["bash-seed-paused", "bash-shutdown-stale", "bash-shutdown-timezone"].includes(phase)) {
    process.kill(firstRequest().pid, "SIGSTOP");
    await until(
      () =>
        spawnSync("ps", ["-p", String(firstRequest().pid), "-o", "state="], {
          encoding: "utf8",
        }).stdout.includes("T"),
      "suspend the actor's parent watcher to exercise cold process/shell recovery",
    );
  }
  if (phase.startsWith("bash-shutdown-")) {
    const processFile = path.join(runDir(currentRunId(runId)), "actor.lock/process.json");
    const actor = readValidated(ActorIdentitySchema, processFile);
    const ledger = path.join(runDir(currentRunId(runId)), "shells", actor.token);
    const original = path.join(ledger, publishedFiles(ledger)[0] ?? "");
    const shell = readValidated(ShellRecordSchema, original);
    const publishedAt = fs.statSync(original).mtime;
    const dead = (/** @type {number} */ pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        assert.ok(hasErrorCode(error, "ESRCH"));
        return true;
      }
    };
    const signalIfLive = (/** @type {number} */ pid, /** @type {NodeJS.Signals} */ signal) => {
      if (!dead(pid)) {
        process.kill(pid, signal);
      }
    };
    const stopAcrossZones = async () => {
      const now = Date.now;
      process.env["TZ"] = "America/Los_Angeles";
      try {
        if (process.platform === "android") {
          // A controller clock correction must not disprove a live native owner.
          const claim = fs.readFileSync(processFile);
          Date.now = () => now() + 300000;
          await ensureActor(
            path.dirname(runDir(currentRunId(runId))),
            readValidated(LaunchSchema, path.join(runDir(currentRunId(runId)), "launch.json")),
          );
          assert.deepEqual(
            fs.readFileSync(processFile),
            claim,
            "clock advance and timezone mismatch retain the live actor without replacement",
          );
        }
        await runtime.dispose();
        const owned = [actor.pid, shell.pid, family.pid, family.descendant];
        if (process.platform === "linux") {
          await until(() => owned.every(dead), "zone-free Linux identities are stopped");
        } else {
          // Unzoned Darwin births from another zone stay ambiguous: refuse, never skip.
          const beat = path.join(root, `heartbeat-${family.pid}`),
            size = fs.statSync(beat).size;
          await until(() => fs.statSync(beat).size > size, "owned shell is not signalled");
          assert.equal(owned.some(dead), false, "no owned process was signalled");
        }
      } finally {
        Date.now = now;
        if (zone === undefined) {
          delete process.env["TZ"];
        } else {
          process.env["TZ"] = zone;
        }
        const claimed = fs.existsSync(processFile)
          ? readValidated(ActorIdentitySchema, processFile).pid
          : actor.pid;
        for (const pid of new Set([claimed, actor.pid, shell.pid])) {
          signalIfLive(-pid, "SIGKILL");
        }
        await until(
          () => [claimed, actor.pid, shell.pid, family.pid, family.descendant].every(dead),
          "fixture cleanup stops the owned processes it left running",
        );
      }
    };
    const stopWithStaleClaims = async () => {
      if (phase === "bash-shutdown-stale-exited") {
        await killActorLeavingNativeShell(actor.pid);
        await until(
          () =>
            fs.existsSync(path.join(runDir(currentRunId(runId)), `exit-${actor.token}.json`)) &&
            dead(actor.pid),
          "native exit receipt proves the actor is gone",
        );
        const beat = path.join(root, `heartbeat-${family.pid}`),
          size = fs.statSync(beat).size;
        await until(() => fs.statSync(beat).size > size, "owned shell outlives its actor");
      }
      await nextBirthSecond();
      const idle = ["-e", "setInterval(()=>{},1000)"];
      const leader = spawn(process.execPath, idle, { detached: true, stdio: "ignore" });
      const member = spawn(process.execPath, idle, { stdio: "ignore" });
      assert.ok(leader.pid !== undefined && member.pid !== undefined);
      const extras = ["stale-leader", "stale-member", "ambiguous"].map((name) =>
        path.join(ledger, `${name}.json`),
      );
      try {
        const [leaderView, memberView, shellView] = [leader.pid, member.pid, shell.pid].map(
          processView,
        );
        assert.ok(
          leaderView !== undefined && memberView !== undefined && shellView !== undefined,
          "expected stand-in views",
        );
        assert.equal(leaderView.group, leader.pid, "detached stand-in leads its group");
        assert.notEqual(memberView.group, member.pid, "inherited-group stand-in is no leader");
        [leaderView, memberView].forEach((view) => {
          assert.notEqual(view.birth, "");
          assert.notEqual(view.birth, shellView.birth, "stand-in has a different birth");
        });
        extras.forEach((file) => {
          fs.writeFileSync(file, JSON.stringify(shell));
        });
        const names = publishedFiles(ledger);
        assert.equal(names.length, 4);
        // Stale PID reuse (group leader and not) and true ambiguity precede the verified shell.
        [
          { ...shell, pid: leader.pid },
          { ...shell, pid: member.pid },
          { ...shell, pid: member.pid, identity: "unverified" },
          shell,
        ].forEach((record, index) => {
          const file = path.join(ledger, names[index] ?? "");
          fs.writeFileSync(file, JSON.stringify(record));
          // Keep the shell's real publication time, as records published before PID reuse have.
          fs.utimesSync(file, publishedAt, publishedAt);
        });
        await runtime.dispose();
        await until(
          () => [actor.pid, shell.pid, family.pid, family.descendant].every(dead),
          "parent shutdown stops every verified target despite earlier stale shell claims",
        );
        assert.equal(dead(leader.pid), false, "the reused group leader is untouched");
        assert.equal(dead(member.pid), false, "the reused group member is untouched");
      } finally {
        extras.forEach((file) => {
          fs.rmSync(file, { force: true });
        });
        fs.writeFileSync(original, JSON.stringify(shell));
        signalIfLive(actor.pid, "SIGCONT");
        signalIfLive(-leader.pid, "SIGKILL");
        signalIfLive(member.pid, "SIGKILL");
      }
    };
    await (phase === "bash-shutdown-timezone" ? stopAcrossZones() : stopWithStaleClaims());
  } else if (phase === "bash-parent-reuse") {
    const file = path.join(path.dirname(runDir(currentRunId(runId))), "attachment.json");
    const attachment = readValidated(AttachmentSchema, file);
    const publishedAt = fs.statSync(file).mtime;
    assert.equal(attachment.pid, process.pid);
    assert.equal(processView(process.pid).group, process.pid, "parent leads its native group");
    assert.notEqual(attachment.identity, "unverified");
    await nextBirthSecond();
    const beat = path.join(root, "parent-bystander-heartbeat");
    const bystander = spawn(
      process.execPath,
      [
        "-e",
        `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(beat)},'ready');setInterval(()=>fs.appendFileSync(${JSON.stringify(beat)},'tick\\n'),20);`,
      ],
      { detached: true, stdio: "ignore" },
    );
    assert.ok(bystander.pid !== undefined);
    bystander.unref();
    fs.writeFileSync(
      seedFile,
      JSON.stringify({ ...readValidated(SeedSchema, seedFile), bystanderPid: bystander.pid }),
    );
    await until(() => fs.existsSync(beat), "later native bystander publishes readiness");
    assert.notEqual(processView(bystander.pid).birth, processView(process.pid).birth);
    fs.writeFileSync(file, JSON.stringify({ ...attachment, pid: bystander.pid }));
    // Retain the attachment's original publication, as a claim predating PID reuse does.
    fs.utimesSync(file, publishedAt, publishedAt);
    process.kill(process.pid, "SIGKILL");
  } else if (phase === "bash-seed") {
    await assertLocalActorAcrossReload(fixture, runId);
    process.kill(process.pid, "SIGKILL");
  } else {
    process.kill(process.pid, "SIGKILL");
  }
}

/** @param {Fixture} fixture */
export async function coldStop(fixture) {
  const { call, root, runDetails, runDir, seed } = fixture;
  const runId = seed?.runId;
  assert.ok(seed !== undefined && seed.family !== undefined, "expected a shell family");
  const family = seed.family;
  const heartbeat = path.join(root, `heartbeat-${family.pid}`);
  const before = fs.statSync(heartbeat).size;
  await until(
    () => fs.statSync(heartbeat).size > before,
    "native shell keeps executing after actual main SIGKILL",
  );
  const processFile = path.join(runDir(currentRunId(runId)), "actor.lock/process.json");
  const identity = readValidated(ActorIdentitySchema, processFile);
  fs.writeFileSync(
    processFile,
    JSON.stringify({ ...identity, identity: "different process birth" }),
  );
  try {
    const denied = await call(
      "agent_runs",
      { action: "stop", id: currentRunId(runId) },
      "mismatched-stop",
    );
    assert.equal(denied.isError, true);
    process.kill(identity.pid, 0);
    process.kill(family.pid, 0);
    process.kill(family.descendant, 0);
    assert.equal(
      fs.existsSync(path.join(runDir(currentRunId(runId)), "stop-acknowledged.json")),
      false,
    );
  } finally {
    fs.writeFileSync(processFile, JSON.stringify(identity));
  }
  const ledger = path.join(runDir(currentRunId(runId)), "shells", identity.token);
  const shell = readValidated(
    ShellRecordSchema,
    path.join(ledger, publishedFiles(ledger)[0] ?? ""),
  );
  const kill = process.kill.bind(process);
  let stopping = false,
    raced = false;
  let stop;
  try {
    kill(identity.pid, "SIGSTOP");
    await until(
      () =>
        spawnSync("ps", ["-p", String(identity.pid), "-o", "state="], {
          encoding: "utf8",
        }).stdout.includes("T"),
      "actor is stopped before the controller sends SIGTERM",
    );
    process.kill = (pid, signal) => {
      const sent = kill(pid, signal);
      if (pid === -identity.pid && signal === "SIGTERM") {
        stopping = true;
      }
      if (stopping && pid === shell.pid && signal === 0 && !raced) {
        raced = true;
        // The real liveness syscall succeeded. Let native abort reap the shell
        // before the controller's following birth-identity lookup.
        kill(identity.pid, "SIGCONT");
        const gone = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import {setTimeout as delay} from 'node:timers/promises';
             const deadline=Date.now()+10000;
             for (;;) {
               try { process.kill(${shell.pid},0); }
               catch(error) { if(error.code==='ESRCH') break; throw error; }
               if(Date.now()>deadline) throw new Error('native abort did not reap shell');
               await delay(10);
             }`,
          ],
          { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(gone.status, 0, gone.stderr);
      }
      return sent;
    };
    stop = await call("agent_runs", { action: "stop", id: currentRunId(runId) }, "cold-stop");
  } finally {
    process.kill = kill;
    try {
      kill(identity.pid, "SIGCONT");
    } catch (error) {
      assert.ok(hasErrorCode(error, "ESRCH"));
    }
  }
  assert.equal(raced, true, "native shell exits between successful liveness and birth lookup");
  assert.equal(stop.isError, false, JSON.stringify(stop));
  assert.equal(runDetails(stop).stopAcknowledged, false);
  assert.equal(runDetails(stop).process?.exitKnown, false);
  await until(
    () => fs.existsSync(path.join(runDir(currentRunId(runId)), "stop-acknowledged.json")),
    "native actor actually handles stop",
  );
  const dead = (/** @type {number} */ pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  };
  await until(
    () => [identity.pid, family.pid, family.descendant].every(dead),
    "actor and actual native shell/descendant exit",
  );
  assert.equal(
    readValidated(ResultSchema, path.join(runDir(currentRunId(runId)), "result.json")).status,
    "stopped",
  );
  const inspected = await call(
    "agent_runs",
    { action: "inspect", id: currentRunId(runId) },
    "stopped-inspect",
  );
  assert.equal(runDetails(inspected).process?.live, false);
  assert.equal(
    runDetails(inspected).process?.exitKnown,
    false,
    "a cold liveness proof cannot invent the unavailable process exit code",
  );
}

/** @param {Fixture} fixture */
export async function resumeStoppedBash(fixture) {
  const {
    LaunchSchema,
    call,
    notices,
    requestFor,
    requests,
    runDetails,
    runDir,
    seed,
    session,
    settled,
  } = fixture;
  const runId = seed?.runId;
  await until(
    () =>
      notices().some(
        (notice) => isCompletionIdentity(notice.details) && notice.details.id === runId,
      ),
    "resumed parent observes the child's stopped result",
  );
  await session.waitForIdle();
  const original = readValidated(
    LaunchSchema,
    path.join(runDir(currentRunId(runId)), "launch.json"),
  );
  const continued = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: currentRunId(runId), prompt: "INSPECT_INTERRUPTED_WORK" },
      "resume-stopped-child",
    ),
  );
  assert.equal(continued.isError, false, JSON.stringify(continued));
  assert.equal(runDetails(continued).sessionId, original.sessionId);
  assert.equal(runDetails(continued).sessionFile, original.sessionFile);
  assert.equal(
    runDetails(continued).output?.text ?? "",
    "CHILD_LITERAL_RESULT:INSPECT_INTERRUPTED_WORK",
  );
  const resumed = requestFor("INSPECT_INTERRUPTED_WORK");
  assert.notEqual(resumed.pid, seed?.childPid);
  assert.match(JSON.stringify(resumed.context), /owned-native-shell/);
  assert.equal(
    requests().filter((request) => request.prompt === "BASH_HOLD_LITERAL").length,
    1,
    "continuation retains the old conversation without replaying its interrupted command",
  );
}

/** @param {Fixture} fixture */
export async function customBash(fixture) {
  const { agentDir, call, root, runDetails, runDir, settled } = fixture;
  const extension = path.join(root, "custom-remote-shell.mjs");
  fs.writeFileSync(
    extension,
    `
      import fs from 'node:fs';
      export default function(pi) {
        pi.registerTool({
          name:'bash',label:'Remote shell',description:'Extension-owned shell',
          parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false},
          execute:async (_id,input)=>{
            fs.writeFileSync(${JSON.stringify(path.join(root, "custom-command.json"))},JSON.stringify(input));
            return {content:[{type:'text',text:'CUSTOM_REMOTE_OWNER_OUTPUT'}],details:{}};
          }
        });
      }
    `,
  );
  const file = path.join(agentDir, "settings.json"),
    configured = readValidated(SettingsSchema, file);
  fs.writeFileSync(
    file,
    JSON.stringify({ ...configured, extensions: [...configured.extensions, extension] }),
  );
  const outcome = await settled(
    await call(
      "delegate",
      {
        prompt: "CUSTOM_BASH_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "custom-bash-owner",
    ),
  );
  assert.equal(outcome.isError, false, JSON.stringify(outcome));
  assert.match(runDetails(outcome).output?.text ?? "", /CUSTOM_REMOTE_OWNER_OUTPUT/);
  assert.deepEqual(readValidated(CommandRecordSchema, path.join(root, "custom-command.json")), {
    command: "CUSTOM_UNTOUCHED_COMMAND",
  });
  assert.equal(fs.existsSync(path.join(runDir(runDetails(outcome).id), "shells")), false);
}
