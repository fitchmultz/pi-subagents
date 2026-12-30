import { hasErrorCode } from "../../../src/shared/unknown.ts";
import { contentText } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import {
  ActorIdentitySchema,
  ClaimSchema,
  ReadySchema,
  SessionHeaderSchema,
  SettingsSchema,
  currentRunId,
  parseValidated,
  readValidated,
} from "./records.mjs";
import { obj, str } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function invalidCwd(fixture) {
  const {
    agentDir,
    call,
    cwdOwner,
    phase,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    runsDetails,
    settled,
  } = fixture;
  const target = path.join(root, "different-child-cwd");
  fs.mkdirSync(target);
  const result = await settled(
    await call(
      "delegate",
      {
        prompt: "CWD_MUST_NOT_DISPATCH",
        cwd: target,
        model: "single-agent-fixture/literal-model",
      },
      "invalid-cwd-owner",
    ),
  );
  if (phase === "cwd-invalid-missing-setter" || phase === "cwd-invalid-wrong-directory") {
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(runDetails(result).status, "failed", JSON.stringify(result));
  } else {
    assert.equal(result.isError, true, JSON.stringify(result));
  }
  assert.equal(requests().length, 0, "incompatible cwd owner fails before provider dispatch");
  assert.match(JSON.stringify(result), /directory|cwd|CWD_OWNER_CONTROLLED_ERROR/i);
  if (phase === "cwd-invalid-missing-setter") {
    const id = runDetails(result).id;
    const names = ["launch.json", "result.json", "output.txt"];
    const frozen = names.map((name) => fs.readFileSync(path.join(runDir(id), name)));
    const oldActor = readValidated(
      ActorIdentitySchema,
      path.join(runDir(id), "actor.lock/process.json"),
    );
    await until(() => {
      try {
        process.kill(oldActor.pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "failed startup actor actually exits before repair");
    const file = path.join(agentDir, "settings.json"),
      configured = readValidated(SettingsSchema, file);
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...configured,
        extensions: configured.extensions.filter((entry) => entry !== cwdOwner),
      }),
    );
    const continued = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id,
          prompt: "REPAIRED_CWD_LITERAL",
        },
        "repaired-startup-continuation",
      ),
    );
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["REPAIRED_CWD_LITERAL"],
    );
    assert.equal(
      runDetails(continued).output?.text ?? "",
      "CHILD_LITERAL_RESULT:REPAIRED_CWD_LITERAL",
    );
    names.forEach((name, index) => {
      assert.deepEqual(fs.readFileSync(path.join(runDir(id), name)), frozen[index]);
    });
    const link = fs.linkSync;
    let faults = 0;
    fs.linkSync = (source, destination) => {
      if (String(destination).endsWith("/actor.lock/process.json") && faults === 0) {
        faults++;
        throw Object.assign(new Error("CONTROLLED_POST_SPAWN_PUBLICATION_EIO"), { code: "EIO" });
      }
      link(source, destination);
    };
    syncBuiltinESMExports();
    try {
      const failedPublication = await call(
        "delegate",
        { prompt: "HOLD:publication", model: "single-agent-fixture/literal-model" },
        "post-spawn-publication-fault",
      );
      assert.equal(failedPublication.isError, true);
      assert.match(
        JSON.stringify(failedPublication.content),
        /CONTROLLED_POST_SPAWN_PUBLICATION_EIO/,
      );
      assert.equal(faults, 1, "the actual main process failed after spawning, not before launch");
    } finally {
      fs.linkSync = link;
      syncBuiltinESMExports();
    }
    await until(
      () => requests().some((r) => r.prompt === "HOLD:publication"),
      "original child actually starts despite foreground publication error",
    );
    const listed = await call("agent_runs", { action: "list" }, "discover-ambiguous-launch");
    const orphan = runsDetails(listed).runs.find(
      (run) => run.id !== id && run.id !== runDetails(continued).id,
    );
    assert.ok(orphan, "canonical launch remains discoverable after post-spawn write failure");
    assert.equal(orphan.completed, false);
    const claim = readValidated(ClaimSchema, path.join(runDir(orphan.id), "actor.lock/claim.json"));
    const ready = readValidated(ReadySchema, path.join(runDir(orphan.id), "ready.json"));
    assert.equal(
      ready.token,
      claim.token,
      "the originally claimed actor publishes its own identity",
    );
    fs.writeFileSync(path.join(root, "release-publication"), "release");
    const original = await settled(orphan.id);
    assert.equal(runDetails(original).output?.text ?? "", "CHILD_LITERAL_RESULT:HOLD:publication");
    const originalBytes = names.map((name) => fs.readFileSync(path.join(runDir(orphan.id), name)));
    const retry = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: orphan.id,
          prompt: "PUBLICATION_RETRY_LITERAL",
        },
        "publication-continue",
      ),
    );
    assert.equal(retry.isError, false, JSON.stringify(retry));
    assert.equal(runDetails(retry).sessionFile, runDetails(original).sessionFile);
    assert.match(runDetails(retry).output?.text ?? "", /PUBLICATION_RETRY_LITERAL/);
    assert.equal(requests().filter((r) => r.prompt === "HOLD:publication").length, 1);
    assert.equal(requests().filter((r) => r.prompt === "PUBLICATION_RETRY_LITERAL").length, 1);
    assert.equal(requestFor("PUBLICATION_RETRY_LITERAL").pid, ready.pid);
    names.forEach((name, index) => {
      assert.deepEqual(fs.readFileSync(path.join(runDir(orphan.id), name)), originalBytes[index]);
    });
  }
}

/** @param {Fixture} fixture */
export async function cwdPlacement(fixture) {
  const {
    LaunchSchema,
    call,
    cwd,
    firstRequest,
    getAgentAPI,
    lastRequest,
    manager,
    phase,
    root,
    runDetails,
    runDir,
    seed,
    seedFile,
    settled,
  } = fixture;
  const active = path.join(root, "active"),
    child = path.join(active, "child");
  const changed = path.join(root, "changed");
  /** @type {[string, string][]} */
  const markers = [
    [cwd, "PARENT_A"],
    [active, "ACTIVE_B"],
    [child, "CHILD_C"],
    [changed, "CHANGED_D"],
  ];
  for (const [directory, literal] of markers) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "marker.txt"), literal);
  }
  async function moveChildCwd() {
    await call("change_dir", { path: active }, "select-parent-active-b");
    assert.equal(manager.getCwd(), cwd);
    const before = fs.readFileSync(manager.getSessionFile() ?? "");
    const first = await settled(
      await call(
        "delegate",
        {
          prompt: "CWD_READ_FIRST",
          cwd: "child",
          context: "fork",
          model: "single-agent-fixture/literal-model",
        },
        "fork-child-c",
      ),
    );
    assert.equal(first.isError, false, JSON.stringify(first));
    assert.equal(fs.realpathSync(runDetails(first).cwd ?? ""), fs.realpathSync(child));
    assert.match(runDetails(first).output?.text ?? "", /CHILD_C/);
    assert.doesNotMatch(runDetails(first).output?.text ?? "", /ACTIVE_B|PARENT_A/);
    assert.deepEqual(
      fs.readFileSync(manager.getSessionFile() ?? "").subarray(0, before.length),
      before,
    );
    const moved = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: runDetails(first).id,
          prompt: "CWD_CHANGE_AND_READ",
        },
        "child-change-d",
      ),
    );
    assert.equal(moved.isError, false, JSON.stringify(moved));
    assert.match(runDetails(moved).output?.text ?? "", /CHANGED_D/);
    assert.match(runDetails(moved).output?.text ?? "", new RegExp(changed));
    const runId = runDetails(moved).id;
    const inherited = readValidated(
      LaunchSchema,
      path.join(runDir(runDetails(first).id), "launch.json"),
    );
    const header = fs.readFileSync(inherited.sessionFile, "utf8").split("\n")[0];
    assert.equal(
      fs.realpathSync(parseValidated(SessionHeaderSchema, header ?? "").cwd ?? ""),
      fs.realpathSync(child),
    );
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId,
        sessionId: manager.getSessionId(),
        sessionFile: manager.getSessionFile(),
        childPid: firstRequest().pid,
        nativeHeader: header,
      }),
    );
  }
  async function reopenChildCwd() {
    const continued = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: currentRunId(seed?.runId),
          prompt: "CWD_READ_AFTER_REOPEN",
        },
        "reopen-child-d",
      ),
    );
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.match(runDetails(continued).output?.text ?? "", /CHANGED_D/);
    assert.match(runDetails(continued).output?.text ?? "", new RegExp(changed));
    assert.equal(
      fs.realpathSync(runDetails(continued).cwd ?? ""),
      fs.realpathSync(child),
      "launch snapshot remains C while owner restores D",
    );
    assert.equal(
      fs.readFileSync(runDetails(continued).sessionFile ?? "", "utf8").split("\n")[0],
      seed?.nativeHeader,
    );
    assert.notEqual(lastRequest().pid, seed?.childPid);
    const resident = lastRequest().pid;
    const alias = path.join(root, "child-alias");
    fs.symlinkSync(child, alias, "dir");
    const reset = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runDetails(continued).id, prompt: "CWD_RESET", cwd: alias },
        "reset-child-to-launch-c",
      ),
    );
    assert.equal(reset.isError, false, JSON.stringify(reset));
    fs.unlinkSync(alias);
    assert.equal(runDetails(reset).cwd, child, "the saved launch path outlives the alias");
    assert.equal(lastRequest().pid, resident, "resetting the execution cwd reuses the hot actor");
    assert.match(runDetails(reset).output?.text ?? "", /CHILD_C/);
    assert.doesNotMatch(runDetails(reset).output?.text ?? "", /CHANGED_D/);
  }
  if (phase === "cwd") {
    await moveChildCwd();
  } else {
    await reopenChildCwd();
  }
  /** @type {{ sessionManager: unknown, result?: { cwd?: string } }} */
  const selection = { sessionManager: manager };
  const agentAPI = getAgentAPI();
  assert.ok(agentAPI !== undefined, "expected the parent extension API");
  agentAPI.events.emit("pi-change-working-dir:resolve-execution-cwd", selection);
  assert.equal(
    fs.realpathSync(selection.result?.cwd ?? ""),
    fs.realpathSync(active),
    "child cannot mutate parent directory selection",
  );
}

/** @param {Fixture} fixture */
export async function cwdContinueOverride(fixture) {
  const { call, requestFor, requests, root, runDetails, runDir, settled } = fixture;
  const worktreeA = path.join(root, "worktree-a");
  const changed = path.join(root, "changed");
  const parentActive = path.join(root, "parent-active");
  const overrideRel = path.join(parentActive, "override-rel");
  const worktreeB = path.join(root, "worktree-b");
  /** @type {[string, string][]} */
  const directories = [
    [worktreeA, "WORKTREE_A"],
    [changed, "CHANGED_D"],
    [parentActive, "PARENT_ACTIVE"],
    [overrideRel, "OVERRIDE_REL"],
    [worktreeB, "WORKTREE_B"],
  ];
  for (const [directory, literal] of directories) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "marker.txt"), literal);
  }
  await call("change_dir", { path: parentActive }, "select-parent-active");
  const first = await settled(
    await call(
      "delegate",
      {
        prompt: "CWD_READ_FIRST",
        cwd: worktreeA,
        model: "single-agent-fixture/literal-model",
      },
      "delegate-worktree-a",
    ),
  );
  assert.equal(first.isError, false, JSON.stringify(first));
  assert.match(runDetails(first).output?.text ?? "", /WORKTREE_A/);
  const firstId = runDetails(first).id;
  const firstPid = requestFor("CWD_READ_FIRST").pid;

  const moved = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: firstId, prompt: "CWD_CHANGE_AND_READ" },
      "child-change-subdir",
    ),
  );
  assert.equal(moved.isError, false, JSON.stringify(moved));
  assert.match(runDetails(moved).output?.text ?? "", /CHANGED_D/);
  const secondId = runDetails(moved).id;

  // Simulate worktree deletion while the resident actor is idle.
  fs.rmSync(worktreeA, { recursive: true, force: true });
  fs.rmSync(changed, { recursive: true, force: true });

  const missingRefused = await call(
    "agent_runs",
    { action: "continue", id: secondId, prompt: "SHOULD_NOT_CREATE_SUCCESSOR" },
    "continue-missing-cwd",
  );
  assert.equal(missingRefused.isError, true);
  assert.ok(contentText(missingRefused).includes(worktreeA), contentText(missingRefused));
  assert.match(contentText(missingRefused), /Pass an existing directory via cwd/);
  assert.doesNotMatch(contentText(missingRefused), /spawn\s+\S+node\s+ENOENT/);
  assert.equal(fs.existsSync(path.join(runDir(secondId), "successor.json")), false);

  const badOverride = await call(
    "agent_runs",
    {
      action: "continue",
      id: secondId,
      prompt: "SHOULD_NOT_CREATE_SUCCESSOR",
      cwd: "does-not-exist",
    },
    "continue-invalid-cwd-override",
  );
  assert.equal(badOverride.isError, true);
  assert.equal(fs.existsSync(path.join(runDir(secondId), "successor.json")), false);

  for (const action of ["list", "inspect", "stop"]) {
    const rejected = await call(
      "agent_runs",
      {
        action,
        ...(action === "list" ? {} : { id: secondId }),
        cwd: worktreeB,
      },
      `non-continue-cwd-${action}`,
    );
    assert.equal(rejected.isError, true, `${action} must reject cwd`);
    assert.match(contentText(rejected), /only supported with action: "continue"/);
  }

  const resumed = await settled(
    await call(
      "agent_runs",
      { action: "continue", id: secondId, prompt: "CWD_READ_OVERRIDDEN", cwd: "override-rel" },
      "continue-override-rel",
    ),
  );
  assert.equal(resumed.isError, false, JSON.stringify(resumed));
  assert.equal(fs.realpathSync(runDetails(resumed).cwd ?? ""), fs.realpathSync(overrideRel));
  assert.match(runDetails(resumed).output?.text ?? "", /OVERRIDE_REL/);
  assert.match(runDetails(resumed).output?.text ?? "", new RegExp(overrideRel));
  assert.notEqual(requestFor("CWD_READ_OVERRIDDEN").pid, firstPid);
  assert.equal(
    fs.realpathSync(
      readValidated(
        obj({ cwd: str() }, { open: true }),
        path.join(runDir(firstId), "cwd-initialized.json"),
      ).cwd,
    ),
    fs.realpathSync(overrideRel),
  );

  // Live child steering must reject changing cwd while allowing same-cwd or omitted cwd.
  const liveLaunch = await call(
    "delegate",
    { prompt: "HOLD:live", cwd: worktreeB, model: "single-agent-fixture/literal-model" },
    "delegate-live-for-cwd",
  );
  assert.equal(liveLaunch.isError, false, JSON.stringify(liveLaunch));
  const liveId = runDetails(liveLaunch).id;
  await until(
    () => requests().some((request) => request.prompt === "HOLD:live"),
    "live child started",
  );
  const liveRejected = await call(
    "agent_runs",
    { action: "continue", id: liveId, prompt: "MUST_REJECT_LIVE_CWD", cwd: overrideRel },
    "live-steer-different-cwd",
  );
  assert.equal(liveRejected.isError, true);
  assert.match(contentText(liveRejected), /resuming a settled run/);
  fs.writeFileSync(path.join(root, "release-live"), "ok");
  await settled(liveLaunch);
}
