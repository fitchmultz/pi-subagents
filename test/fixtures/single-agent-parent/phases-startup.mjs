import { hasErrorCode } from "../../../src/shared/unknown.ts";
import { until } from "./process-observation.mjs";
import {
  AdmissionSchema,
  NumericExitOutcomeSchema,
  readActorIdentity,
  readValidated,
} from "./records.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function startupDeath(fixture) {
  const { call, ownIdentity, phase, root, runDetails, runDir, runsTool, write } = fixture;
  if (phase === "startup-death-managed") {
    await runsTool().execute("attach", { action: "list" });
    write(path.join(runDir(""), "attachment.json"), {
      ...ownIdentity(process.ppid),
      attached: true,
      generation: "launcher",
    });
  }
  const launched = await call(
    "delegate",
    { prompt: "STARTUP", model: "single-agent-fixture/literal-model" },
    "startup",
  );
  const directory = runDir(runDetails(launched).id);
  await until(() => fs.existsSync(path.join(root, "entered")), "native session_start entered");
  assert.equal(
    Number(fs.readFileSync(path.join(root, "entered"))),
    readActorIdentity(directory).pid,
  );
  fs.writeFileSync(path.join(root, "actor-directory"), directory);
  process.kill(process.pid, "SIGKILL");
}

/** @param {Fixture} fixture */
export async function earlyGuidance(fixture) {
  const { LaunchSchema, call, enqueue, firstRequest, requests, root, runDetails, runDir, settled } =
    fixture;
  const launched = await call(
    "delegate",
    { prompt: "ORIGINAL", model: "single-agent-fixture/literal-model" },
    "early",
  );
  const { id } = runDetails(launched);
  const dir = runDir(id);
  await until(() => fs.existsSync(path.join(root, "entered")), "native input preflight entered");
  const admission = (/** @type {string} */ command) =>
    path.join(dir, "admissions", `${command}.json`);
  assert.equal(readValidated(AdmissionSchema, admission(id)).state, "accepted");
  const steer = await call("agent_runs", { action: "continue", id, prompt: "CORRECTION" }, "steer");
  const command = runDetails(steer).command;
  assert.ok(command !== undefined);
  // A stale stop proves the actor has scanned past the steer while input remains blocked.
  const launch = readValidated(LaunchSchema, path.join(dir, "launch.json"));
  const barrier = enqueue(path.dirname(dir), launch, {
    action: "stop",
    actorToken: "old-generation",
  });
  await until(
    () => fs.existsSync(admission(barrier)),
    "actor processed the preflight command batch",
  );
  assert.equal(fs.existsSync(admission(command)), false);
  fs.writeFileSync(path.join(root, "release-gate"), "");
  assert.equal(runDetails(await settled(launched)).result?.status, "completed");
  assert.equal(readValidated(AdmissionSchema, admission(command)).state, "accepted");
  assert.deepEqual(
    requests().map((r) => r.prompt),
    ["CORRECTION"],
  );
  assert.equal(JSON.stringify(firstRequest().context).split("CORRECTION").length, 2);
  assert.match(JSON.stringify(firstRequest().context), /ORIGINAL/);
}

/** @param {Fixture} fixture */
export async function sdkProfiles(fixture) {
  const {
    LaunchSchema,
    agentDir,
    agents,
    cwd,
    delegateTool,
    faux,
    manager,
    models,
    repo,
    requests,
    root,
    runDetails,
    sdk,
    settings,
    write,
  } = fixture;
  const otherDir = path.join(root, "other");
  fs.mkdirSync(otherDir);
  const marker = path.join(root, "profile.mjs");
  fs.writeFileSync(
    marker,
    `export default pi => pi.on("input", e => ({action:"transform", text:"OTHER:" + e.text}));`,
  );
  write(path.join(otherDir, "settings.json"), {
    extensions: [path.join(repo, "test/fixtures/single-agent-provider.mjs"), marker],
    defaultProjectTrust: "always",
  });
  const otherManager = sdk.SessionManager.create(cwd, path.join(root, "other-sessions"));
  const otherServices = await sdk.createAgentSessionServices({
    cwd,
    agentDir: otherDir,
    modelRuntime: models,
    settingsManager: settings,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: [agents] },
  });
  const { session: other } = await sdk.createAgentSessionFromServices({
    services: otherServices,
    sessionManager: otherManager,
    model: faux.getModel(),
  });
  try {
    await other.bindExtensions({ mode: "print" });
    const fork = typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function";
    const second = other.agent.state.tools.find((tool) => tool.name === "delegate");
    assert.ok(second);
    const model = "single-agent-fixture/literal-model";
    const [firstRun, secondRun] = await Promise.all([
      delegateTool().execute("one", { prompt: "ONE", model }),
      second.execute("two", { prompt: "TWO", model }),
    ]);
    const expected = fork ? otherDir : agentDir;
    for (const [profile, parent, receipt] of /** @type {const} */ ([
      [agentDir, manager, firstRun],
      [expected, otherManager, secondRun],
    ])) {
      const directory = path.join(
        profile,
        "sessions/agent-runs",
        parent.getSessionId(),
        runDetails(receipt).id,
      );
      assert.equal(
        readValidated(LaunchSchema, path.join(directory, "launch.json")).agentDir,
        profile,
      );
      await until(() => fs.existsSync(path.join(directory, "result.json")), "profile result");
    }
    assert.deepEqual(
      requests()
        .map((r) => r.prompt)
        .sort((a, b) => String(a).localeCompare(String(b))),
      ["ONE", fork ? "OTHER:TWO" : "TWO"],
    );
    assert.equal(
      fs.existsSync(
        path.join(fork ? agentDir : otherDir, "sessions/agent-runs", otherManager.getSessionId()),
      ),
      false,
    );
  } finally {
    await other.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(other.dispose.bind(other));
  }
}

/** @param {Fixture} fixture */
export async function extensionHandleExit(fixture) {
  const { call, childRegistered, requests, runDetails, runDir, settled } = fixture;
  const launched = await call(
    "delegate",
    {
      prompt: "HOLD:extension-handle",
      model: "single-agent-fixture/literal-model",
    },
    "extension-launch",
  );
  const id = runDetails(launched).id;
  await until(
    () => requests().some((request) => request.prompt === "HOLD:extension-handle"),
    "the child with the native file-trigger extension enters its prompt",
  );
  const actor = readActorIdentity(runDir(id));
  // Intercom shutdown joins the actor's bounded broker startup connect before the
  // 5000 ms Stop escalation ceiling. Graceful exit is the contract once it registered.
  await childRegistered(id);
  await call("agent_runs", { action: "stop", id }, "extension-stop");
  await settled(id);
  await until(
    () => fs.existsSync(path.join(runDir(id), `shutdown-${actor.token}.json`)),
    "the actor finishes native disposal and publishes shutdown",
  );
  await until(() => {
    try {
      process.kill(actor.pid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  }, "the finished actor exits despite the extension's retained filesystem watcher");
  const exit = path.join(runDir(id), `exit-${actor.token}.json`);
  await until(() => fs.existsSync(exit), "the launcher publishes the actor's actual exit");
  const exited = readValidated(NumericExitOutcomeSchema, exit);
  assert.deepEqual(
    [exited.code, exited.signal],
    [0, null],
    "native disposal ends with a clean actor exit, not parent SIGKILL escalation",
  );
}
