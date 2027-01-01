import { contentText } from "./harness.mjs";
import { parkedRuntime } from "./parked-runtime.mjs";
import { until } from "./process-observation.mjs";
import {
  ReadySchema,
  ResultSchema,
  currentRunId,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import { probeCalled } from "./tool-exposure.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import writeFileAtomic from "write-file-atomic";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function parkIdleSiblings(fixture) {
  const {
    agentDir,
    call,
    faux,
    fauxAssistantMessage,
    notices,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    sdk,
    session,
  } = fixture;
  const model = "single-agent-fixture/literal-model";
  const launch = async (/** @type {string} */ name) => {
    const receipt = await call("delegate", { prompt: `HOLD:${name}`, model }, `park-${name}`);
    assert.equal(receipt.isError, false, JSON.stringify(receipt));
    const id = runDetails(receipt).id;
    return { id, dir: runDir(id) };
  };
  const older = await launch("older");
  const newer = await launch("newer");
  const ownerBase = fs.realpathSync(path.dirname(older.dir));
  const lastIdle = path.join(
    agentDir,
    "sessions",
    ".agent-idle",
    `${createHash("sha256").update(ownerBase).digest("hex").slice(0, 16)}.json`,
  );
  const lastIdleToken = () => {
    try {
      return readValidated(ReadySchema, lastIdle).token;
    } catch {
      return;
    }
  };
  const alive = (/** @type {number} */ pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const complete = async (/** @type {string} */ name, /** @type {number} */ count) => {
    faux.setResponses([fauxAssistantMessage("PARENT_LITERAL_FINISHED")]);
    fs.writeFileSync(path.join(root, `release-${name}`), "release");
    await until(() => notices().length === count, `${name} sibling completion publishes`);
    await session.waitForIdle();
  };
  await until(
    () =>
      requests().some((request) => request.prompt === "HOLD:older") &&
      requests().some((request) => request.prompt === "HOLD:newer"),
    "both sibling providers start in separate actor processes",
  );
  const olderPid = requestFor("HOLD:older").pid;
  const newerPid = requestFor("HOLD:newer").pid;
  const olderToken = readActorIdentity(older.dir).token;
  const newerToken = readActorIdentity(newer.dir).token;
  assert.notEqual(olderPid, newerPid);
  assert.equal(fs.existsSync(lastIdle), false, "active siblings write no last-idle marker");
  await complete("older", 1);
  if (typeof sdk.writeWorkingSession !== "function") {
    await complete("newer", 2);
    assert.equal(
      alive(olderPid) && alive(newerPid),
      true,
      "official Pi keeps both siblings resident",
    );
    assert.equal(fs.existsSync(lastIdle), false);
    assert.equal(
      [older.dir, newer.dir].some((directory) =>
        ["parked.json", "park-failed.json"].some((name) =>
          fs.existsSync(path.join(directory, name)),
        ),
      ),
      false,
    );
  } else {
    await until(
      () => lastIdleToken() === olderToken,
      "older final-idle transition publishes the newest-idle hint",
    );
    assert.equal(alive(newerPid), true, "active sibling is neither parked nor displaced");
    assert.equal(fs.existsSync(path.join(newer.dir, "result.json")), false);
    await complete("newer", 2);
    await until(
      () => lastIdleToken() === newerToken,
      "newer final-idle transition becomes the newest idle sibling",
    );
    const olderParked = path.join(older.dir, "parked.json");
    await until(
      () => fs.existsSync(olderParked) && !alive(olderPid),
      "displaced older sibling parks and exits",
    );
    assert.equal(alive(newerPid), true, "newest sibling remains warm");
    assert.equal(fs.existsSync(path.join(newer.dir, "parked.json")), false);
    const resumed = await call(
      "agent_runs",
      { action: "continue", id: older.id, prompt: "PARK_OLDER_SECOND" },
      "park-sibling-continue",
    );
    assert.equal(resumed.isError, false, JSON.stringify(resumed));
    faux.setResponses([fauxAssistantMessage("PARENT_LITERAL_FINISHED")]);
    const nextId = runDetails(resumed).id;
    await until(() => {
      try {
        return (
          readValidated(ResultSchema, path.join(runDir(nextId), "result.json")).status ===
          "completed"
        );
      } catch {
        return false;
      }
    }, "restored older sibling completes its continuation");
    const second = requestFor("PARK_OLDER_SECOND");
    assert.notEqual(second.pid, olderPid, "parked sibling restores a new process");
    assert.match(JSON.stringify(second.context), /CHILD_LITERAL_RESULT:HOLD:older/);
    assert.equal(fs.existsSync(olderParked), false, "restoration adopts its parked authority");
    const resumedToken = readActorIdentity(older.dir).token;
    await until(
      () => lastIdleToken() === resumedToken,
      "continued sibling becomes the newest idle child",
    );
    const newerParked = path.join(newer.dir, "parked.json");
    await until(
      () => fs.existsSync(newerParked) && !alive(newerPid),
      "previous newest sibling parks when displaced",
    );
    assert.equal(alive(second.pid), true);
    assert.equal(fs.existsSync(olderParked), false);
  }
}

/** @param {Fixture} fixture */
export async function park(fixture) {
  const {
    call,
    childRegistered,
    exposure,
    faux,
    fauxAssistantMessage,
    manager,
    notices,
    ownIdentity,
    phase,
    publishedRecords,
    requestFor,
    requests,
    root,
    runDetails,
    runDir,
    sdk,
    seedFile,
    session,
    settled,
    shellPolls,
    write,
  } = fixture;
  const { parkedAuthority, failedWake, failedSdkWake } = parkedRuntime(fixture);
  const model = "single-agent-fixture/literal-model";
  const childCwd = path.join(root, "parked-child-worktree");
  if (phase === "park-wake-outcome") {
    fs.mkdirSync(childCwd);
  }
  const receipt = await call(
    "delegate",
    { prompt: "PARK_FIRST", model, ...(phase === "park-wake-outcome" ? { name: "moved" } : {}) },
    "park-launch",
  );
  const runId = runDetails(receipt).id;
  faux.setResponses([fauxAssistantMessage("PARK_NOTICE")]);
  await until(() => notices().length === 1, "first child completion publishes");
  await session.waitForIdle();
  if (phase === "park-wake-outcome") {
    faux.setResponses([fauxAssistantMessage("PARK_MOVED_NOTICE")]);
    const moved = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runId, prompt: "PARK_MOVED", cwd: childCwd },
        "move-before-parking",
      ),
    );
    assert.equal(runDetails(moved).status, "completed");
    assert.equal(runDetails(moved).cwd, childCwd);
  }
  const first = requestFor(phase === "park-wake-outcome" ? "PARK_MOVED" : "PARK_FIRST");
  // The woken child of park-exposure must still load the tool its saved settings defer.
  const next = exposure === undefined ? "PARK_SECOND" : "EXPOSURE_PROBE";
  if (phase === "park-shells") {
    const actor = readActorIdentity(runDir(currentRunId(runId)));
    const ledger = path.join(runDir(currentRunId(runId)), "shells", actor.token);
    const sleepers = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    const stop = async (
      /** @type {import("node:child_process").ChildProcess | undefined} */ child,
    ) => {
      assert.ok(child !== undefined, "expected a sleeper process");
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => {
          child.once("exit", resolve);
        });
        child.kill("SIGKILL");
        await exited;
      }
    };
    try {
      await Promise.all(
        sleepers.map(
          (child) =>
            new Promise((resolve) => {
              child.once("spawn", resolve);
            }),
        ),
      );
      const claims = sleepers.map((child) => ({ ...ownIdentity(child.pid), token: actor.token }));
      assert.ok(claims.every((claim) => claim.identity !== "unverified"));
      await stop(sleepers[0]);
      fs.mkdirSync(ledger, { recursive: true });
      const deadClaimPayload = `${JSON.stringify(claims[0])}\n`;
      Array.from({ length: 580 }).forEach((_, index) => {
        fs.writeFileSync(path.join(ledger, `history-${index}.json`), deadClaimPayload);
      });
      const claim = (/** @type {string} */ name, /** @type {unknown} */ identity) =>
        write(path.join(ledger, name), identity);
      claim("live.json", claims[1]);
      const polls = () => {
        const file = path.join(root, "shell-polls.jsonl");
        return fs.existsSync(file) ? shellPolls() : [];
      };
      const advance = async (/** @type {number} */ elapsed) => {
        writeFileAtomic.sync(path.join(root, "advance-clock"), String(elapsed));
        await until(
          () =>
            fs.existsSync(path.join(root, "clock-advanced")) &&
            fs.readFileSync(path.join(root, "clock-advanced"), "utf8") === String(elapsed),
          `the actor checks its clock at offset ${elapsed}`,
        );
      };
      fs.writeFileSync(path.join(root, "advance-clock"), "");
      await until(
        () => polls().some((poll) => poll.scans > 0 && poll.opens.includes("live.json")),
        "the idle actor validates its live owned shell",
      );
      await advance(0);
      const from = polls().length;
      await until(() => polls().length >= from + 3, "three completed live-shell parking checks");
      assert.ok(
        polls()
          .slice(from)
          .every(
            (poll) => poll.scans === 0 && poll.opens.length === 1 && poll.opens[0] === "live.json",
          ),
        "a live witness avoids rereading the historical shell set on recurring idle checks",
      );
      const rescan = async (
        /** @type {() => void | Promise<void>} */ change,
        /** @type {string} */ name,
      ) => {
        const start = polls().length;
        await change();
        await until(
          () =>
            polls()
              .slice(start)
              .some((poll) => poll.scans > 0 && poll.opens.includes(name)),
          `the actor revalidates the current shell set and discovers ${name}`,
        );
        assert.equal(fs.existsSync(path.join(runDir(currentRunId(runId)), "parked.json")), false);
        assert.equal(
          fs.existsSync(path.join(runDir(currentRunId(runId)), "park-failed.json")),
          false,
        );
      };
      await rescan(async () => {
        claim("new.json", claims[2]);
        await stop(sleepers[1]);
      }, "new.json");
      await rescan(() => {
        claim("renamed.json", claims[2]);
        fs.unlinkSync(path.join(ledger, "new.json"));
      }, "renamed.json");
      await rescan(() => {
        claim("replacement.json", claims[2]);
        claim("renamed.json", claims[0]);
      }, "replacement.json");
      const clearing = polls().length;
      await stop(sleepers[2]);
      await until(
        () =>
          polls()
            .slice(clearing)
            .some((poll) => poll.scans > 0 && poll.opens.includes("replacement.json")),
        "the actor observes the last owned shell has exited",
      );
      const resident = () => {
        for (const name of ["actor.lock/parking.json", "parked.json", "park-failed.json"]) {
          assert.equal(
            fs.existsSync(path.join(runDir(currentRunId(runId)), name)),
            false,
            `a fresh five-minute shell-free interval is required before ${name}`,
          );
        }
      };
      resident();
      let cleared = polls().length;
      await advance(299999);
      resident();
      assert.equal(polls().length, cleared, "shell-free idle does not rescan historical shells");

      const entering = polls().length;
      faux.setResponses([fauxAssistantMessage("PARK_SHELL_NOTICE")]);
      const continued = await call(
        "agent_runs",
        { action: "continue", id: runId, prompt: "HOLD:parkshells" },
        "park-short-shell",
      );
      assert.equal(continued.isError, false, JSON.stringify(continued));
      await until(
        () => requests().some((request) => request.prompt === "HOLD:parkshells"),
        "the native actor enters the turn its shell will outlive",
      );
      claim("short.json", claims[3]);
      fs.writeFileSync(path.join(root, "release-parkshells"), "");
      await until(() => notices().length === 2, "the shell-owning turn completes");
      await session.waitForIdle();
      await until(
        () =>
          polls()
            .slice(entering)
            .some((poll) => poll.scans > 0 && poll.opens.includes("short.json")),
        "the idle actor discovers its shell before the five-minute deadline",
      );
      await advance(539999);
      const exiting = polls().length;
      await stop(sleepers[3]);
      await until(
        () =>
          polls()
            .slice(exiting)
            .some((poll) => poll.scans > 0 && poll.opens.includes("short.json")),
        "the actor observes its short-lived shell exit before the original idle deadline",
      );
      resident();
      cleared = polls().length;
      await advance(599999);
      resident();
      await advance(839998);
      resident();
      assert.equal(polls().length, cleared, "the renewed interval does not rescan shell history");
      await advance(839999);
    } finally {
      await Promise.all(sleepers.map(stop));
    }
  }
  if (phase !== "park-shells") {
    fs.writeFileSync(path.join(root, "advance-clock"), "");
  }
  const parked = path.join(runDir(currentRunId(runId)), "parked.json");
  if (phase === "park-stop") {
    const dir = runDir(currentRunId(runId));
    await until(
      () => fs.existsSync(path.join(root, "final-save-held")),
      "worker holds its final native save",
    );
    try {
      const stop = await call("agent_runs", { action: "stop", id: runId }, "park-stop");
      assert.equal(stop.isError, false, JSON.stringify(stop));
      await until(
        () => fs.existsSync(path.join(dir, "stop-acknowledged.json")),
        "the worker handles SIGTERM while final capture is held",
      );
      assert.equal(fs.existsSync(parked), false);
    } finally {
      fs.unlinkSync(path.join(root, "advance-clock"));
      fs.writeFileSync(path.join(root, "release-save"), "");
    }
  }
  if (phase === "park-orphan") {
    // This owner dies while the child's native save is blocked (official Pi stays resident).
    const forked = typeof sdk.writeWorkingSession === "function";
    await until(
      () => fs.existsSync(path.join(root, forked ? "save-held" : "clock-advanced")),
      "parking preparation blocks",
    );
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId,
        sessionId: manager.getSessionId(),
        sessionFile: manager.getSessionFile(),
        childPid: first.pid,
      }),
    );
    process.kill(process.pid, "SIGKILL");
  }
  if (phase === "park-command") {
    // A continuation enqueued while the native save is held runs only after its release.
    const forked = typeof sdk.writeWorkingSession === "function";
    await until(
      () => fs.existsSync(path.join(root, forked ? "save-held" : "clock-advanced")),
      "parking preparation blocks",
    );
    faux.setResponses([fauxAssistantMessage("PARK_RACED_NOTICE")]);
    const commands = path.join(runDir(currentRunId(runId)), "commands");
    const earlier = fs.readdirSync(commands).length;
    const continued = call(
      "agent_runs",
      { action: "continue", id: runId, prompt: "PARK_RACED" },
      "park-raced",
    );
    await until(
      () => fs.readdirSync(commands).length > earlier,
      "continuation is enqueued during the held save",
    );
    fs.writeFileSync(path.join(root, "release-save"), "");
    const accepted = await continued;
    assert.equal(accepted.isError, false, JSON.stringify(accepted));
    const raced = await settled(runDetails(accepted).id, "raced continuation completes");
    assert.equal(runDetails(raced).result?.status, "completed");
    const second = requestFor("PARK_RACED");
    assert.equal(second.pid, first.pid, "the resident actor runs it");
  } else if (typeof sdk.writeWorkingSession !== "function") {
    // Official Pi cannot capture exact working state, so the actor stays resident.
    await until(() => fs.existsSync(path.join(root, "clock-advanced")), "idle period passes");
    faux.setResponses([fauxAssistantMessage("RESIDENT_NOTICE")]);
    await call("agent_runs", { action: "continue", id: runId, prompt: next }, "stay");
    await until(() => requests().some((request) => request.prompt === next), "turn");
    const second = requestFor(next);
    assert.equal(second.pid, first.pid);
    assert.deepEqual(
      ["parked.json", "park-failed.json"].filter((name) =>
        fs.existsSync(path.join(runDir(currentRunId(runId)), name)),
      ),
      [],
    );
  } else {
    const failed = path.join(runDir(currentRunId(runId)), "park-failed.json");
    await until(
      () =>
        fs.existsSync(phase === "park-failed" ? failed : parked) ||
        (phase === "park-stop" && fs.existsSync(failed)),
      "idle actor exits with a truthful park outcome",
    );
    await until(() => {
      try {
        process.kill(first.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "parked actor process exits");
    // The exited actor keeps its broker identity; no departure is announced.
    await childRegistered(runId);
    if (phase === "park-failed") {
      // A failed final capture never falls back to a journal-only reopen.
      const refused = await call(
        "agent_runs",
        { action: "continue", id: runId, prompt: "PARK_SECOND" },
        "park-refused",
      );
      assert.equal(refused.isError, true, JSON.stringify(refused));
      assert.match(contentText(refused), /without saving its exact working state/);
      assert.equal(fs.existsSync(parked), false);
      assert.equal(
        requests().some((request) => request.prompt === "PARK_SECOND"),
        false,
      );
      assert.equal(publishedRecords("native-actor-starts.jsonl").length, 1);
    } else if (phase === "park-wake-outcome") {
      await failedWake(parked, childCwd, runId);
    } else if (phase === "park-sdk-outcome") {
      await failedSdkWake(parked, runId);
    } else {
      await parkedAuthority(parked, runId);
      if (phase === "park-stop") {
        assert.ok(fs.existsSync(parked), "stop invalidated the final native save");
      }
      faux.setResponses([fauxAssistantMessage("PARK_SECOND_NOTICE")]);
      const resumed = await call(
        "agent_runs",
        { action: "continue", id: runId, prompt: next },
        "park-continue",
      );
      assert.equal(resumed.isError, false, JSON.stringify(resumed));
      await until(
        () => requests().some((request) => request.prompt === next),
        "restored actor runs the next turn",
      );
      const second = requestFor(next);
      assert.notEqual(second.pid, first.pid);
      assert.match(JSON.stringify(second.context), /CHILD_LITERAL_RESULT:PARK_FIRST/);
      assert.equal(requests().filter((request) => request.prompt === "PARK_FIRST").length, 1);
      assert.equal(fs.existsSync(parked), false);
      const journal = fs
        .readdirSync(runDir(currentRunId(runId)))
        .find((name) => name.endsWith(".jsonl"));
      const saved = fs.readFileSync(path.join(runDir(currentRunId(runId)), journal ?? ""), "utf8");
      assert.match(
        saved,
        /"customType":"park-fixture-save"/,
        "save-handler entries survive restore",
      );
    }
  }
  if (exposure !== undefined) {
    await until(() => notices().length === 2, "the continued child's turn completes");
    probeCalled(fixture, exposure.declared);
  }
}
