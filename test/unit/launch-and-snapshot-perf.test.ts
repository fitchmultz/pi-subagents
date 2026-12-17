import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ForkOptions } from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { generation, parkedAuthority } from "../../src/agent/generation.ts";
import { runtimeEntry } from "../../src/agent/host.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { actor } from "../../src/agent/process.ts";
import { executeOwnerDelegate } from "../../src/agent/run-controls.ts";
import { launchAt, ownerDirectory } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { dead, until } from "../support/single-agent-runtime.ts";

nodeTest(
  "a standby binds one launch only, then shutdown retires its unassigned replacement",
  async (t) => {
    const cwd = text(process.env.HOME);
    const agentDir = getPiAgentDir();
    const marker = path.join(cwd, "child-factories");
    const extensions = path.join(agentDir, "extensions");
    fs.mkdirSync(extensions, { recursive: true });
    const file = path.join(extensions, "standby.js");
    fs.writeFileSync(
      file,
      `
import fs from "node:fs";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, process.cwd(), process.env.PI_CODING_AGENT_DIR, process.env.PI_INTERCOM_PARENT_SESSION_ID]) + "\\n");
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("assigned")]);
  pi.registerProvider(model.provider);
}`,
    );
    t.after(() => fs.rmSync(file, { force: true }));
    const workers: ChildProcess[] = [];
    const fork = childProcess.fork;
    const observed = t.mock.method(
      childProcess,
      "fork",
      (entry: string | URL, args: readonly string[], options: ForkOptions) => {
        const child = fork(entry, args, options);
        if (args.includes("--standby")) {
          child.once("message", (message: unknown) => {
            if (message === "ready") {
              workers.push(child);
            }
          });
        }
        return child;
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      observed.mock.restore();
      syncBuiltinESMExports();
    });
    const manager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const native = await createNativeSessionFixture({
      cwd,
      agentDir,
      sessionManager: manager,
      configure: agents,
    });
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    try {
      const delegate = native.session.agent.state.tools.find((entry) => entry.name === "delegate");
      assert.ok(delegate);
      // Non-delegating sessions pay zero standby RSS; the first delegation warms a spare for follow-ups.
      assert.equal(workers.length, 0);
      const firstReceipt = await delegate.execute("cold", { prompt: "First", readOnly: true });
      const firstId = text(json(textAt(firstReceipt.content)).id);
      await until(
        () => fs.existsSync(path.join(base, firstId, "result.json")),
        "initial cold completion",
      );
      await until(() => workers.length === 1, "unassigned SDK worker ready after first delegation");
      fs.rmSync(marker, { force: true });
      const receipt = await delegate.execute("warm", { prompt: "Start", readOnly: true });
      const id = text(json(textAt(receipt.content)).id);
      const current = actor(base, launchAt(base, id, owner));
      assert.ok(current);
      assert.equal(current.pid, workers[0]?.pid);
      await until(
        () => fs.existsSync(path.join(base, id, "result.json")),
        "assigned native completion",
      );
      assert.equal(
        json(fs.readFileSync(path.join(base, id, "result.json"), "utf8")).status,
        "completed",
      );
      await until(() => workers.length === 2, "standby replenished");
      assert.notEqual(workers[1]?.pid, current.pid);
      assert.equal(
        fs.readFileSync(marker, "utf8").trim(),
        JSON.stringify([current.pid, fs.realpathSync(cwd), agentDir, owner]),
      );
    } finally {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    }
    await until(
      () => workers.every((child) => child.exitCode !== null || child.signalCode !== null),
      "assigned and idle workers exited",
    );
  },
);

nodeTest(
  "cross-directory delegation validates and executes the target provider in one runner",
  async (t) => {
    const cwd = text(process.env.HOME);
    const agentDir = getPiAgentDir();
    const project = path.join(cwd, "project");
    const extensions = path.join(project, ".pi/extensions");
    fs.mkdirSync(extensions, { recursive: true });
    const log = path.join(cwd, "loads");
    fs.writeFileSync(
      path.join(extensions, "project.js"),
      `
import fs from "node:fs";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
export default function project(pi) {
  fs.appendFileSync(${JSON.stringify(log)}, process.pid + "\\n");
  pi.on("session_start", () => {
    const intercom = pi.getAllTools().find((tool) => tool.name === "intercom");
    fs.writeFileSync("entry-" + process.pid, intercom?.sourceInfo.path ?? "");
    if (!fs.existsSync("crash")) return;
    console.log("authorized console");
    const accepted = process.stdout.write(Buffer.from("authorized stdout\\n"), () => {
      process.stderr.write("authorized stderr: " + accepted + "\\n", "utf8", () => {
        throw new Error("fatal runner diagnostic");
      });
    });
  });
  const now = performance.now.bind(performance);
  let start;
  performance.now = () => {
    if (start === undefined && fs.existsSync("park-" + process.pid)) start = now();
    return start === undefined ? now() : start + (now() - start) * 1000;
  };
  const core = createFauxCore({ provider: "project-only", api: "openai-responses", models: [{ id: "exact:low", reasoning: true }] });
  core.setResponses([fauxAssistantMessage(String(process.pid))]);
  pi.registerProvider(createProvider({
    id: "project-only",
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: core.models,
    api: { stream: core.stream, streamSimple: core.streamSimple },
  }));
}
`,
    );
    const sessionManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const native = await createNativeSessionFixture({
      cwd,
      agentDir,
      sessionManager,
      configure: agents,
    });
    t.after(async () => {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });
    const owner = sessionManager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const call = async (name: string, args: object) => {
      const tool = native.session.agent.state.tools.find((entry) => entry.name === name);
      assert.ok(tool);
      return text(json(textAt((await tool.execute("launch", args)).content)).id);
    };
    const delegate = (model: string) =>
      call("delegate", { cwd: project, prompt: "Start", model, thinking: "high" });
    const model = "project-only/exact:low";
    await assert.rejects(delegate(model), /unavailable; no fallback/);
    assert.equal(fs.existsSync(log), false);
    new ProjectTrustStore(agentDir).set(project, true);
    await assert.rejects(delegate("project-only/exac"), /unavailable; no fallback/);
    const loads = () => fs.readFileSync(log, "utf8").trim().split("\n").map(Number);
    assert.equal(loads().length, 1);
    // Publication fails after a valid verdict and before ensureActor can take ownership.
    const missing = path.join(cwd, "no-owner-directory");
    await assert.rejects(
      executeOwnerDelegate({
        base: missing,
        signal: undefined,
        shutdown: new AbortController().signal,
        assertAttached: () => assert.fail("publication should have failed"),
        prepareLaunch: (signal) =>
          prepareLaunch({
            signal,
            base: missing,
            owner,
            agentDir,
            context: native.context,
            executionCwd: cwd,
            input: { prompt: "Not published", cwd: project, model },
            thinking: "high",
          }),
      }),
      { code: "ENOENT" },
    );
    const rejected = loads();
    assert.equal(rejected.length, 2);
    await until(() => rejected.every(dead), "invalid and unpublished candidate processes exit");
    assert.deepEqual(
      fs.readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()),
      [],
    );
    const completed = async (id: string) => {
      const launch = launchAt(base, id, owner);
      const current = actor(base, launch);
      assert.ok(current);
      await until(() => fs.existsSync(path.join(base, id, "result.json")), "native result");
      assert.equal(
        fs.readFileSync(path.join(base, id, "output.txt"), "utf8").trim(),
        String(current.pid),
      );
      return current;
    };
    const id = await delegate(model);
    const first = await completed(id);
    const launch = launchAt(base, id, owner);
    assert.equal(launch.model, "exact:low");
    assert.equal(launch.thinking, "high");
    assert.deepEqual(loads(), [...rejected, first.pid]);
    await t.test("parked continuation reuses the validating runner", async (sub) => {
      const parking = typeof Reflect.get(native.session, "acquireWorkingSession");
      if (parking !== "function" && process.env.PI_COMPAT_HOST !== "fork") {
        sub.skip("requires Fitch Pi working-session parking");
        return;
      }
      assert.equal(parking, "function");
      fs.writeFileSync(path.join(project, `park-${first.pid}`), "");
      await until(() => dead(first.pid), "original runner parks");
      assert.equal(parkedAuthority(first.directory)?.token, first.token);
      const next = await call("agent_runs", { action: "continue", id, prompt: "Resume" });
      const restored = await completed(next);
      assert.notEqual(restored.token, first.token);
      assert.equal(parkedAuthority(first.directory), undefined);
      assert.deepEqual(loads(), [...rejected, first.pid, restored.pid]);
    });
    await t.test("settled continuation never loads the predecessor's old entry", async () => {
      const priorId = await delegate(model);
      const prior = await completed(priorId);
      await call("agent_runs", { action: "stop", id: priorId });
      await until(() => dead(prior.pid), "settled predecessor exits");

      const saved = launchAt(base, priorId, owner);
      const entry = path.join(cwd, "old-entry.js");
      const marker = path.join(cwd, "old-entry-loaded");
      fs.writeFileSync(
        entry,
        `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(marker)}, "loaded");
export default function old() {}`,
      );
      fs.writeFileSync(
        path.join(prior.directory, "launch.json"),
        JSON.stringify({ ...saved, entry }),
      );
      // Force preflight without putting a real deadline in the model's history.
      SessionManager.open(saved.sessionFile).appendCustomEntry("marker", { persistentDeadline: 1 });
      const before = loads();
      const next = await call("agent_runs", { action: "continue", id: priorId, prompt: "Resume" });
      const resumed = await completed(next);
      assert.equal(fs.existsSync(marker), false);
      assert.equal(
        fs.readFileSync(path.join(project, `entry-${resumed.pid}`), "utf8"),
        runtimeEntry(),
      );
      assert.deepEqual(loads(), [...before, resumed.pid]);
    });
    await t.test(
      "authorized runner logs direct writes and still exits on uncaught errors",
      async () => {
        fs.writeFileSync(path.join(project, "crash"), "");
        const crashed = actor(base, launchAt(base, await delegate(model), owner));
        assert.ok(crashed);
        const exit = () => generation(crashed.directory, crashed).exit;
        await until(() => exit() !== undefined, "fatal runner exit");
        assert.equal(exit()?.code, 1);
        const diagnostic = fs.readFileSync(path.join(crashed.directory, "runner.log"), "utf8");
        assert.match(diagnostic, /authorized console/);
        assert.match(diagnostic, /authorized stdout/);
        assert.match(diagnostic, /authorized stderr: true/);
        assert.match(diagnostic, /Error: fatal runner diagnostic\n\s+at /);
      },
    );
  },
);
