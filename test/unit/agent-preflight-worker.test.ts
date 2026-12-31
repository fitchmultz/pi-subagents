import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { generation, parkedAuthority } from "../../src/agent/generation.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { childEnvironment, RunnerStandby, RunnerPreparation } from "../../src/agent/actor-spawn.ts";
import { preflight } from "../../src/agent/preflight.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { actor } from "../../src/agent/process.ts";
import { executeOwnerDelegate } from "../../src/agent/run-controls.ts";
import { launchAt, ownerDirectory } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { dead, until } from "../support/single-agent-runtime.ts";

nodeTest("preflight validates the exact joined SDK worker without another fork", async (t) => {
  const cwd = text(process.env["HOME"]);
  const agentDir = path.join(cwd, "joined-agent");
  const marker = path.join(agentDir, "pid");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "extensions", "probe.js"),
    `
    import fs from "node:fs";
    import { fauxProvider } from "@earendil-works/pi-ai";
    export default function probe(pi){
      const model=fauxProvider();
      pi.registerProvider(model.provider);
      fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));
    }`,
  );
  const target = {
    cwd,
    agentDir,
    sdk: packageRoot(),
    owner: "joined",
    trusted: true,
    entry: runtimeEntry(),
  };
  const fork = t.mock.method(childProcess, "fork");
  syncBuiltinESMExports();
  const runners = new RunnerStandby();
  const signal = new AbortController().signal;
  try {
    runners.update(0, "joined", signal);
    const worker = fork.mock.calls[0]?.result;
    assert.ok(worker?.pid !== undefined);
    {
      using preparation = new RunnerPreparation(signal, { runners, id: "joined" });
      await RunnerPreparation.join(preparation.signal, target);
      assert.equal(fs.existsSync(marker), false);
      const model = fauxProvider().getModel();
      await preflight(
        target,
        { kind: "native", input: { model: `${model.provider}/${model.id}` }, thinking: "low" },
        preparation.signal,
      );
      assert.equal(fs.readFileSync(marker, "utf8"), String(worker.pid));
      assert.equal(fork.mock.calls.length, 1);
      assert.equal(
        worker.listenerCount("message"),
        0,
        "preflight removes message listener on settle",
      );
      assert.equal(worker.listenerCount("close"), 0, "preflight removes close listener on settle");
      assert.equal(
        worker.listenerCount("error"),
        1,
        "preflight leaves a stateless error guard on a live candidate",
      );
      assert.doesNotThrow(() => worker.emit("error", new Error("late candidate error")));
    }
    await until(
      () => worker.exitCode !== null || worker.signalCode !== null,
      "unpublished validating runner exited",
    );
  } finally {
    runners.close();
    for (const { result } of fork.mock.calls) {
      if (result?.exitCode === null && result.signalCode === null) {
        result.kill();
      }
    }
    fork.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const failure of ["throw", "callback"] as const) {
  nodeTest(`standby assignment falls back to a fresh runner on EPIPE (${failure})`, async (t) => {
    const fork = t.mock.method(childProcess, "fork");
    syncBuiltinESMExports();
    const runners = new RunnerStandby();
    const signal = new AbortController().signal;
    try {
      runners.update(0, "broken", signal);
      const standby = fork.mock.calls[0]?.result;
      assert.ok(standby?.pid !== undefined);
      const send = t.mock.method(
        standby,
        "send",
        (_message: unknown, callback?: (error: Error) => void) => {
          const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          if (failure === "throw") {
            throw error;
          }
          process.nextTick(() => (callback ? callback(error) : standby.emit("error", error)));
          return false;
        },
      );
      using preparation = new RunnerPreparation(signal, { runners, id: "broken" });
      const env = childEnvironment({
        sdk: packageRoot(),
        agentDir: getPiAgentDir(),
        owner: "broken",
      });
      const worker = await RunnerPreparation.validate(preparation.signal, process.cwd(), env);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(worker?.connected, true);
      assert.notEqual(worker.pid, standby.pid);
      assert.equal(runners.active, false);
      await until(
        () => standby.exitCode !== null || standby.signalCode !== null,
        "broken standby exited",
      );
    } finally {
      runners.close();
      for (const { result } of fork.mock.calls) {
        if (result?.exitCode === null && result.signalCode === null) {
          result.kill();
        }
      }
      fork.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

nodeTest(
  "cross-directory delegation validates and executes the target provider in one runner",
  async (t) => {
    const cwd = text(process.env["HOME"]);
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
      return text(json(textAt((await tool.execute("launch", args)).content))["id"]);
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
      if (parking !== "function" && process.env["PI_COMPAT_HOST"] !== "fork") {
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

nodeTest(
  "headless preflight never triggers network catalog discovery during initial model selection",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "preflight-offline-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    const refreshLog = path.join(root, "refresh-log.jsonl");
    const sdk = packageRoot();
    const loadNativeAiPath = fileURLToPath(new URL("../support/native-host.ts", import.meta.url));
    fs.writeFileSync(
      path.join(extDir, "dynamic-provider.js"),
      [
        'import { appendFileSync } from "node:fs";',
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function dynamicProbe(pi) {",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(sdk)});`,
        '  const staticFallback = fauxProvider({ provider: "fallback-static", models: [{ id: "static-model", reasoning: true }] });',
        "  pi.registerProvider(staticFallback.provider);",
        '  const template = fauxProvider({ provider: "dynamic-probe", models: [{ id: "recommended", reasoning: true }] });',
        "  let models = [];",
        "  pi.registerProvider({",
        "    ...template.provider,",
        "    getModels: () => models,",
        "    getAllModels: () => models,",
        '    getDefaultModelId: () => "recommended",',
        "    refreshModels: async (context) => {",
        `      appendFileSync(${JSON.stringify(refreshLog)}, JSON.stringify({ allowNetwork: context.allowNetwork }) + "\\n");`,
        "      if (context.allowNetwork) {",
        "        models = template.provider.getModels();",
        "      }",
        "    },",
        "  });",
        "}",
      ].join("\n"),
    );
    const previousOffline = process.env["PI_OFFLINE"];
    delete process.env["PI_OFFLINE"];
    t.after(() => {
      if (previousOffline === undefined) {
        delete process.env["PI_OFFLINE"];
      } else {
        process.env["PI_OFFLINE"] = previousOffline;
      }
    });
    const selection = await preflight(
      { cwd, agentDir, sdk, entry: runtimeEntry(), owner: "offline-probe", trusted: true },
      { kind: "headless", input: {} },
      undefined,
    );
    const calls = fs
      .readFileSync(refreshLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => json(line) as { allowNetwork?: unknown });
    assert.ok(calls.length > 0, "expected local cache refresh calls");
    assert.deepEqual(
      calls.filter((call) => call.allowNetwork === true),
      [],
      `expected zero network refresh calls, got ${JSON.stringify(calls)}`,
    );
    assert.equal(selection.model.provider, "fallback-static");
    assert.equal(selection.model.id, "static-model");
  },
);

nodeTest(
  "preflight cleans up listeners and kills non-candidate worker when worker.send throws",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const target = {
      cwd,
      agentDir: path.join(cwd, "send-fail-agent"),
      sdk: packageRoot(),
      owner: "send-fail",
      trusted: true,
      entry: runtimeEntry(),
    };
    const realFork = childProcess.fork;
    let spawnedWorker: ChildProcess | undefined;
    const forkMock = t.mock.method(
      childProcess,
      "fork",
      (...args: Parameters<typeof childProcess.fork>) => {
        const child = realFork.apply(childProcess, args);
        spawnedWorker = child;
        child.send = () => {
          throw Object.assign(new Error("simulated IPC send failure"), {
            code: "ERR_IPC_CHANNEL_CLOSED",
          });
        };
        return child;
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(preflight(target, { kind: "headless", input: {} }, undefined), {
        code: "ERR_IPC_CHANNEL_CLOSED",
      });
      assert.ok(spawnedWorker !== undefined);
      const worker = spawnedWorker;
      assert.equal(worker.listenerCount("message"), 0);
      assert.equal(worker.listenerCount("close"), 0);
      await until(
        () => worker.exitCode !== null || worker.signalCode !== null,
        "non-candidate worker killed after send failure",
      );
    } finally {
      forkMock.mock.restore();
      syncBuiltinESMExports();
      if (spawnedWorker && spawnedWorker.exitCode === null && spawnedWorker.signalCode === null) {
        spawnedWorker.kill("SIGKILL");
      }
    }
  },
);
