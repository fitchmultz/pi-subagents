import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type ForkOptions } from "node:child_process";
import defaultFs from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, fauxProvider } from "@earendil-works/pi-ai";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { generation, parkedAuthority } from "../../src/agent/generation.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import {
  childEnvironment,
  RunnerStandby,
  RunnerPreparation,
  spawnActor,
} from "../../src/agent/actor-spawn.ts";
import { preflight } from "../../src/agent/preflight.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { ensureActor, actor, ownIdentity } from "../../src/agent/process.ts";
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

nodeTest("a waiting delegate keeps the host alive until SDK readiness", () => {
  const spawnModule = new URL("../../src/agent/actor-spawn.ts", import.meta.url);
  const hostModule = new URL("../../src/agent/host.ts", import.meta.url);
  const probe = childProcess.execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {RunnerStandby,childEnvironment} from ${JSON.stringify(spawnModule.href)};
    import {packageRoot} from ${JSON.stringify(hostModule.href)};
    const pool=new RunnerStandby();
    pool.update(0,"call");
    const child=await pool.take("call",new AbortController().signal,process.cwd(),childEnvironment({sdk:packageRoot(),agentDir:process.env.HOME,owner:"probe"}));
    child.disconnect();
    console.log(child.pid);
  `,
    ],
    { encoding: "utf8" },
  );
  assert.match(probe.trim(), /^\d+$/u);
});

nodeTest("standby subscribes only to tool calls and skips idle assistant content", async (t) => {
  const native = await createNativeSessionFixture({
    cwd: text(process.env["HOME"]),
    agentDir: getPiAgentDir(),
    configure(pi) {
      const on = t.mock.method(pi, "on");
      agents(pi);
      const subscriptions: readonly unknown[][] = on.mock.calls.map((call) => call.arguments);
      assert.deepEqual(
        subscriptions.filter(([type]) => type === "message_update").map((args) => args[2]),
        [{ assistantMessageEventTypes: ["toolcall_start", "toolcall_delta", "toolcall_end"] }],
      );
    },
  });
  t.after(native.dispose);
  const message = fauxAssistantMessage("No delegation.");
  const content = message.content;
  const scan = t.mock.fn(() => content);
  Object.defineProperty(message, "content", { get: scan });
  await native.session.extensionRunner.emitMessageEnd({ type: "message_end", message });
  assert.equal(scan.mock.callCount(), 0);
});

nodeTest(
  "streaming keeps one lookahead worker for a delegate burst; cancellation and shutdown retire only unassigned workers",
  async (t) => {
    const cwd = text(process.env["HOME"]);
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
    const ready = new Set<ChildProcess>();
    const fork = childProcess.fork;
    const observed = t.mock.method(
      childProcess,
      "fork",
      (entry: string | URL, args: readonly string[], options: ForkOptions) => {
        const child = fork(entry, args, options);
        if (args.includes("--standby")) {
          workers.push(child);
          child.once("message", (message: unknown) => {
            if (message === "ready") {
              ready.add(child);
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
    // Direct tool calls leave the owner idle. Record completions without starting
    // a new assistant turn that would retire any unclaimed standby worker.
    const sendMessage = native.pi.sendMessage.bind(native.pi);
    t.mock.method(
      native.pi,
      "sendMessage",
      (...[message, options]: Parameters<typeof sendMessage>) =>
        sendMessage(
          message,
          message.customType === "agent-completion" ? { ...options, triggerTurn: false } : options,
        ),
    );
    try {
      const delegate = native.session.agent.state.tools.find((entry) => entry.name === "delegate");
      assert.ok(delegate);
      const update = async (names: string[], index: number, id = String(index)) => {
        const partial = fauxAssistantMessage(
          names.map((name, i) => fauxToolCall(name, {}, { id: i === index ? id : String(i) })),
        );
        await native.session.extensionRunner.emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: { type: "toolcall_start", partial, contentIndex: index },
        });
      };
      await update(["read"], 0);
      assert.equal(workers.length, 0);
      await update(["delegate"], 0, "idle");
      const idle = workers[0];
      assert.ok(idle);
      await until(() => ready.has(idle), "unassigned SDK ready");
      assert.equal(fs.existsSync(marker), false);
      await native.session.extensionRunner.emit({
        type: "session_tree",
        newLeafId: null,
        oldLeafId: null,
      });
      await until(
        () => idle.exitCode !== null || idle.signalCode !== null,
        "branch change retired worker",
      );
      workers.shift();
      ready.clear();
      const names = ["delegate", "delegate", "delegate"];
      for (const index of [0, 0, 1, 2]) {
        await update(names, index);
      }
      assert.equal(workers.length, 1);
      const warm = workers[0];
      assert.ok(warm);
      await until(() => ready.has(warm), "one unclaimed SDK ready");
      assert.equal(fs.existsSync(marker), false);
      await native.session.extensionRunner.emitMessageEnd({
        type: "message_end",
        message: fauxAssistantMessage(
          names.map((name, i) => fauxToolCall(name, {}, { id: String(i) })),
          { stopReason: "toolUse" },
        ),
      });
      const receipts = await Promise.all(
        names.map((_, index) =>
          delegate.execute(String(index), { prompt: "Start", readOnly: true }),
        ),
      );
      const ids = receipts.map((receipt) => text(json(textAt(receipt.content))["id"]));
      const pids = ids.map((id) => actor(base, launchAt(base, id, owner))?.pid);
      assert.equal(new Set(pids).size, 3);
      assert.equal(pids[0], warm.pid);
      await until(
        () => ids.every((id) => fs.existsSync(path.join(base, id, "result.json"))),
        "all native completions",
      );
      for (const id of ids) {
        assert.equal(
          json(fs.readFileSync(path.join(base, id, "result.json"), "utf8"))["status"],
          "completed",
        );
      }
      assert.deepEqual(
        fs.readFileSync(marker, "utf8").trim().split("\n").toSorted(),
        pids.map((pid) => JSON.stringify([pid, fs.realpathSync(cwd), agentDir, owner])).toSorted(),
      );
      const cold = await delegate.execute("0", { prompt: "Cold", readOnly: true });
      const coldId = text(json(textAt(cold.content))["id"]);
      await until(() => fs.existsSync(path.join(base, coldId, "result.json")), "cold completion");
      assert.ok(!pids.includes(actor(base, launchAt(base, coldId, owner))?.pid));
      assert.equal(workers.length, 1);
      await update(["delegate"], 0, "replaced");
      await update(["bash"], 0, "other");
      await update(["delegate"], 0, "aborted");
      await native.session.extensionRunner.emitMessageEnd({
        type: "message_end",
        message: fauxAssistantMessage("", { stopReason: "aborted" }),
      });
      await update(["delegate"], 0, "unexecuted");
      await native.session.extensionRunner.emit({ type: "agent_end", messages: [] });
      assert.equal(workers.length, 4);
      await until(
        () =>
          workers.slice(1).every((child) => child.exitCode !== null || child.signalCode !== null),
        "unused workers exited before shutdown",
      );
      await update(["delegate"], 0, "shutdown");
      assert.equal(workers.length, 5);
      assert.equal(fs.readFileSync(marker, "utf8").trim().split("\n").length, 4);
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

function standbyStubs(t: TestContext, mode: "ready" | "wedged") {
  const realFork = childProcess.fork;
  const spawned: ChildProcess[] = [];
  const readiness = new Map<ChildProcess, Promise<void>>();
  const script =
    mode === "ready"
      ? 'process.once("disconnect", () => process.exit(0)); setTimeout(() => process.exit(0), 30_000); process.send?.("ready"); setInterval(() => {}, 1000)'
      : 'process.once("disconnect", () => process.exit(0)); setTimeout(() => process.exit(0), 30_000); setInterval(() => {}, 1000)';
  const fork = t.mock.method(
    childProcess,
    "fork",
    (entry: string | URL, args: readonly string[], options: ForkOptions) => {
      if (!args.includes("--standby")) {
        return realFork(entry, args, options);
      }
      const child = childProcess.spawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
      });
      spawned.push(child);
      if (mode === "ready") {
        readiness.set(
          child,
          new Promise<void>((resolve) => {
            child.once("message", (message: unknown) => {
              if (message === "ready") {
                resolve();
              }
            });
          }),
        );
      }
      return child;
    },
  );
  syncBuiltinESMExports();
  const waitReady = async (child: ChildProcess) => {
    await readiness.get(child);
  };
  const waitExited = async (child: ChildProcess) => {
    assert.ok(child.pid !== undefined);
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    }
    assert.ok(dead(child.pid));
  };
  t.after(() => {
    for (const child of spawned) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    fork.mock.restore();
    syncBuiltinESMExports();
  });
  return { spawned, waitReady, waitExited };
}

nodeTest("standby take times out and tears down a wedged warming runner", async (t) => {
  const { spawned } = standbyStubs(t, "wedged");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runners = new RunnerStandby();
  try {
    runners.update(0, "wedged", undefined);
    const wedged = spawned[0];
    assert.ok(wedged?.pid !== undefined);
    t.mock.timers.tick(5_000);
    const taking = runners.take(
      "wedged",
      new AbortController().signal,
      process.cwd(),
      childEnvironment({ sdk: packageRoot(), agentDir: getPiAgentDir(), owner: "wedged" }),
    );
    t.mock.timers.tick(5_000);
    assert.equal(runners.active, false);
    const result = await taking;
    assert.equal(result, undefined);
    t.mock.timers.reset();
    await until(
      () => wedged.exitCode !== null || wedged.signalCode !== null,
      "wedged standby process terminated",
    );
    assert.ok(dead(wedged.pid));
  } finally {
    t.mock.timers.reset();
    runners.close();
  }
});

nodeTest(
  "ready standby idles out after the shared five-minute policy without activity refresh",
  async (t) => {
    const realFork = childProcess.fork;
    const spawned: ChildProcess[] = [];
    const fork = t.mock.method(
      childProcess,
      "fork",
      (entry: string | URL, args: readonly string[], options: ForkOptions) => {
        const child = realFork(entry, args, options);
        if (args.includes("--standby")) {
          spawned.push(child);
        }
        return child;
      },
    );
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const runners = new RunnerStandby();
    try {
      runners.update(0, "warm-call", undefined);
      const warm = spawned[0];
      assert.ok(warm?.pid !== undefined);
      await new Promise<void>((resolve) => {
        warm.once("message", () => resolve());
      });
      assert.equal(runners.active, true);
      t.mock.timers.tick(10_000);
      assert.equal(dead(warm.pid), false);
      assert.equal(runners.active, true);
      t.mock.timers.tick(4 * 60_000);
      assert.equal(dead(warm.pid), false);
      assert.equal(runners.active, true);
      runners.update(1, "second-call", undefined);
      runners.update(1, undefined, undefined);
      runners.update(0, "warm-call", undefined);
      runners.discard("unrelated-tool");
      assert.equal(spawned.length, 1);
      assert.equal(runners.active, true);
      assert.equal(dead(warm.pid), false);
      t.mock.timers.tick(50_000);
      assert.equal(runners.active, false);
      if (warm.exitCode === null && warm.signalCode === null) {
        await new Promise<void>((resolve) => {
          warm.once("exit", () => resolve());
        });
      }
      assert.ok(dead(warm.pid));
      const forked = spawned.length;
      runners.update(0, "warm-call", undefined);
      runners.update(0, "", undefined);
      assert.equal(spawned.length, forked);
      assert.equal(runners.active, false);

      runners.update(1, "", undefined);
      const unnamed = spawned[forked];
      assert.ok(unnamed?.pid !== undefined);
      await new Promise<void>((resolve) => {
        unnamed.once("message", () => resolve());
      });
      t.mock.timers.tick(5 * 60_000);
      assert.equal(runners.active, false);
      if (unnamed.exitCode === null && unnamed.signalCode === null) {
        await new Promise<void>((resolve) => {
          unnamed.once("exit", () => resolve());
        });
      }
      assert.ok(dead(unnamed.pid));
      runners.update(1, "final-id", undefined);
      runners.update(1, "final-id", undefined);
      runners.update(1, "", undefined);
      assert.equal(spawned.length, forked + 1);
      assert.equal(runners.active, false);
    } finally {
      t.mock.timers.reset();
      runners.close();
      for (const child of spawned) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      fork.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest("timed-out warming call ID does not fork again on late updates", async (t) => {
  const { spawned } = standbyStubs(t, "wedged");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runners = new RunnerStandby();
  try {
    runners.update(0, "expired-call", undefined);
    const standby = spawned[0];
    assert.ok(standby?.pid !== undefined);
    t.mock.timers.tick(10_000);
    assert.equal(runners.active, false);
    if (standby.exitCode === null && standby.signalCode === null) {
      await new Promise<void>((resolve) => {
        standby.once("exit", () => resolve());
      });
    }
    assert.equal(
      standby.exitCode !== null || standby.signalCode !== null,
      true,
      "warming standby killed after readiness budget",
    );
    assert.ok(dead(standby.pid));
    runners.update(0, "expired-call", undefined);
    runners.update(0, "", undefined);
    assert.equal(spawned.length, 1);
    assert.equal(runners.active, false);
    runners.update(0, "next-call", undefined);
    assert.equal(spawned.length, 2);
    assert.equal(runners.active, true);
  } finally {
    t.mock.timers.reset();
    runners.close();
  }
});

nodeTest("timed-out warming calls remain suppressed per call index", async (t) => {
  const { spawned } = standbyStubs(t, "wedged");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runners = new RunnerStandby();
  const expire = async (index: number, id: string) => {
    const before = spawned.length;
    runners.update(index, id, undefined);
    const standby = spawned[before];
    assert.ok(standby?.pid !== undefined);
    t.mock.timers.tick(10_000);
    if (standby.exitCode === null && standby.signalCode === null) {
      await new Promise<void>((resolve) => {
        standby.once("exit", () => resolve());
      });
    }
    assert.ok(dead(standby.pid));
    assert.equal(runners.active, false);
  };
  try {
    await expire(0, "call-a");
    await expire(1, "call-b");
    const forked = spawned.length;
    runners.update(0, "call-a", undefined);
    assert.equal(spawned.length, forked);
    assert.equal(runners.active, false);
  } finally {
    t.mock.timers.reset();
    runners.close();
  }
});

nodeTest("retain, close, abort, and claim deterministically retire a ready standby", async (t) => {
  const { spawned, waitReady, waitExited } = standbyStubs(t, "ready");
  const runners = new RunnerStandby();
  try {
    runners.update(0, "retained", undefined);
    const retained = spawned[0];
    assert.ok(retained?.pid !== undefined);
    await waitReady(retained);
    runners.retain(new Set(["other-call"]));
    assert.equal(runners.active, false);
    await waitExited(retained);

    runners.update(1, "closed", undefined);
    const closed = spawned[1];
    assert.ok(closed?.pid !== undefined);
    await waitReady(closed);
    runners.close();
    assert.equal(runners.active, false);
    await waitExited(closed);

    const controller = new AbortController();
    runners.update(2, "aborted", controller.signal);
    const aborted = spawned[2];
    assert.ok(aborted?.pid !== undefined);
    await waitReady(aborted);
    controller.abort();
    assert.equal(runners.active, false);
    await waitExited(aborted);

    runners.update(3, "claimed", undefined);
    const claimed = spawned[3];
    assert.ok(claimed?.pid !== undefined);
    await waitReady(claimed);
    const worker = await runners.take(
      "claimed",
      new AbortController().signal,
      process.cwd(),
      childEnvironment({ sdk: packageRoot(), agentDir: getPiAgentDir(), owner: "claim" }),
    );
    assert.equal(worker, claimed);
    assert.equal(runners.active, false);
    assert.equal(dead(claimed.pid), false);
  } finally {
    runners.close();
  }
});

nodeTest(
  "post-ready standby exit or disconnect suppresses late updates for its call",
  async (t) => {
    const { spawned, waitReady, waitExited } = standbyStubs(t, "ready");
    const runners = new RunnerStandby();
    try {
      runners.update(0, "warm-call", undefined);
      const exited = spawned[0];
      assert.ok(exited?.pid !== undefined);
      await waitReady(exited);
      exited.kill("SIGKILL");
      await waitExited(exited);
      assert.equal(runners.active, false);
      const afterExit = spawned.length;
      runners.update(0, "warm-call", undefined);
      runners.update(0, "", undefined);
      assert.equal(spawned.length, afterExit);
      assert.equal(runners.active, false);

      runners.update(1, "", undefined);
      const disconnected = spawned[afterExit];
      assert.ok(disconnected?.pid !== undefined);
      await waitReady(disconnected);
      disconnected.disconnect();
      await waitExited(disconnected);
      assert.equal(runners.active, false);
      const afterDisconnect = spawned.length;
      runners.update(1, "final-id", undefined);
      runners.update(1, "final-id", undefined);
      runners.update(1, "", undefined);
      assert.equal(spawned.length, afterDisconnect);
      assert.equal(runners.active, false);
    } finally {
      runners.close();
    }
  },
);

nodeTest(
  "spawnActor surfaces foreground publication failure without killing the spawned runner",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-publish-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(path.join(dir, "actor.lock"), { recursive: true });
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const spawned: ChildProcess[] = [];
    const realSpawn = childProcess.spawn;
    const spawnMock = t.mock.method(childProcess, "spawn", () => {
      const child = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      });
      spawned.push(child);
      return child;
    });
    const openMock = t.mock.method(fs.promises, "open", () =>
      Promise.reject(Object.assign(new Error("simulated disk full"), { code: "ENOSPC" })),
    );
    const realOpenSync = defaultFs.openSync;
    const openSyncMock = t.mock.method(
      defaultFs,
      "openSync",
      (file: defaultFs.PathLike, flags?: defaultFs.OpenMode, mode?: defaultFs.Mode | null) => {
        if (String(file).includes("exit-")) {
          throw Object.assign(new Error("simulated exit disk full"), { code: "ENOSPC" });
        }
        return realOpenSync.call(defaultFs, file, flags ?? "r", mode ?? undefined);
      },
    );
    syncBuiltinESMExports();
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    let spawnedCalled = false;
    let releasedCalled = false;
    let releaseDeadCalled = false;
    let reapedToken: string | undefined;
    try {
      await assert.rejects(
        spawnActor(base, launch, "tok-1", {
          spawned: () => {
            spawnedCalled = true;
          },
          release: () => {
            releasedCalled = true;
          },
          releaseDead: () => {
            releaseDeadCalled = true;
          },
          reaped: (token) => {
            reapedToken = token;
          },
        }),
        { code: "ENOSPC" },
      );
      assert.equal(spawnedCalled, true);
      assert.equal(releasedCalled, false);
      assert.equal(releaseDeadCalled, false);
      const child = spawned[0];
      assert.ok(child?.pid !== undefined);
      assert.equal(
        child.exitCode === null && child.signalCode === null,
        true,
        "foreground publication failure must not kill the started runner",
      );
      assert.equal(dead(child.pid), false);
      assert.equal(
        reapedToken,
        undefined,
        "a running child must not be reaped by publication failure",
      );
      process.kill(-child.pid, "SIGKILL");
      await until(() => reapedToken === "tok-1", "exit handler reaped token after runner exit");
      assert.deepEqual(uncaught, [], "ENOSPC during exit receipt write must not escape");
    } finally {
      process.off("uncaughtException", onUncaught);
      openMock.mock.restore();
      openSyncMock.mock.restore();
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      for (const child of spawned) {
        if (child.pid !== undefined && !dead(child.pid)) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  },
);

nodeTest(
  "spawnActor keeps the event loop alive until aborted spawn cleanup runs reaped and releaseDead",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "spawn-keepalive-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(path.join(dir, "actor.lock"), { recursive: true });
    const eventsFile = path.join(root, "events.jsonl");
    const actorSpawnUrl = new URL("../../src/agent/actor-spawn.ts", import.meta.url).href;
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnActor } from ${JSON.stringify(actorSpawnUrl)};
const eventsFile = ${JSON.stringify(eventsFile)};
const record = (entry) => fs.appendFileSync(eventsFile, JSON.stringify(entry) + "\\n");
const realOpenSync = fs.openSync.bind(fs);
let runnerLogFd;
fs.openSync = (...args) => {
  const fd = realOpenSync(...args);
  if (String(args[0]).endsWith("runner.log")) runnerLogFd = fd;
  return fd;
};
const originalCloseSync = fs.closeSync.bind(fs);
let failed = false;
fs.closeSync = (fd) => {
  if (!failed && fd === runnerLogFd) {
    failed = true;
    originalCloseSync(fd);
    throw Object.assign(new Error("simulated aborted spawn"), { code: "EIO" });
  }
  return originalCloseSync(fd);
};
syncBuiltinESMExports();
spawnActor(${JSON.stringify(base)}, ${JSON.stringify(launch)}, "tok-keepalive", {
  spawned: () => record("spawned"),
  release: () => record("release"),
  releaseDead: () => record("releaseDead"),
  reaped: (token) => record("reaped:" + token),
}).catch((error) => {
  record("rejected:" + (error && typeof error === "object" && "code" in error ? error.code : String(error)));
});
`;
    const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, signal) => resolve([exitCode, signal]));
    });
    assert.equal(code, 0, Buffer.concat(stderr).toString("utf8"));
    const events = fs
      .readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => String(JSON.parse(line)));
    assert.ok(events.includes("spawned"), `expected spawned in ${JSON.stringify(events)}`);
    assert.ok(
      events.includes("reaped:tok-keepalive"),
      `headless Node exited before reaped ran: ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.includes("releaseDead"),
      `headless Node exited before releaseDead ran: ${JSON.stringify(events)}`,
    );
    assert.ok(
      events.some((entry) => entry.startsWith("rejected:")),
      `expected rejection recorded: ${JSON.stringify(events)}`,
    );
  },
);

nodeTest(
  "aborted spawn releases actor.lock including orphan publication temps so retries launch cleanly",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "aborted-spawn-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const dir = path.join(base, "run-1");
    fs.mkdirSync(dir, { recursive: true });
    const launch = {
      version: 1 as const,
      id: "run-1",
      rootId: "run-1",
      owner: "owner-1",
      cwd: root,
      agentDir: getPiAgentDir(),
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile: path.join(dir, "child.jsonl"),
      sessionId: "child-session-1",
      context: "fresh" as const,
      provider: "faux",
      model: "model",
      thinking: "low" as const,
      trusted: true,
      createdAt: Date.now(),
      prompt: "Start",
    };
    const spawned: ChildProcess[] = [];
    const realSpawn = childProcess.spawn;
    const spawnMock = t.mock.method(
      childProcess,
      "spawn",
      (...args: Parameters<typeof childProcess.spawn>) => {
        const child = realSpawn(...args);
        spawned.push(child);
        return child;
      },
    );
    const realOpenSync = defaultFs.openSync;
    let runnerLogFd: number | undefined;
    const openSyncMock = t.mock.method(
      defaultFs,
      "openSync",
      (file: defaultFs.PathLike, flags?: defaultFs.OpenMode, mode?: defaultFs.Mode | null) => {
        const fd = realOpenSync.call(defaultFs, file, flags ?? "r", mode ?? undefined);
        if (String(file).endsWith("runner.log")) {
          runnerLogFd = fd;
        }
        return fd;
      },
    );
    const originalCloseSync = defaultFs.closeSync;
    let faultPending = true;
    const orphanTemps: string[] = [];
    const closeSyncMock = t.mock.method(defaultFs, "closeSync", (fd: number) => {
      if (faultPending && fd === runnerLogFd) {
        faultPending = false;
        // Simulate an interrupted publication temp already inside actor.lock.
        const orphan = path.join(
          dir,
          "actor.lock",
          "process.json.00000000-0000-0000-0000-000000000000.tmp",
        );
        fs.writeFileSync(orphan, "{");
        orphanTemps.push(orphan);
        originalCloseSync.call(defaultFs, fd);
        throw Object.assign(new Error("simulated interrupted publication"), { code: "EIO" });
      }
      originalCloseSync.call(defaultFs, fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(ensureActor(base, launch), { code: "EIO" });
      const first = spawned[0];
      assert.ok(first?.pid !== undefined);
      await until(() => dead(first.pid ?? 0), "aborted runner terminated");
      assert.equal(orphanTemps.length, 1, "aborted spawn must leave an orphan publication temp");
      assert.equal(fs.existsSync(orphanTemps[0] ?? ""), false);
      assert.equal(
        fs.existsSync(path.join(dir, "actor.lock")),
        false,
        "confirmed-dead abort must release actor.lock",
      );

      await ensureActor(base, launch);
      const second = spawned[1];
      assert.ok(second?.pid !== undefined);
      assert.equal(actor(base, launch)?.pid, second.pid);
    } finally {
      openSyncMock.mock.restore();
      closeSyncMock.mock.restore();
      spawnMock.mock.restore();
      syncBuiltinESMExports();
      for (const child of spawned) {
        if (child.pid !== undefined && !dead(child.pid)) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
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

nodeTest(
  "redirectRunnerLog survives log write EBADF and preserves exit code 1 on uncaught errors",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "runner-log-ebadf-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = path.join(root, "runs");
    const rootId = "44444444-4444-4444-8444-444444444444";
    fs.mkdirSync(path.join(base, rootId), { recursive: true });
    const marker = path.join(root, "survived");
    const preflightUrl = new URL("../../src/agent/preflight.ts", import.meta.url).href;
    const script = path.join(root, "probe.mjs");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
let logFd;
const realOpen = fs.openSync;
fs.openSync = function (...args) {
  const fd = realOpen.apply(fs, args);
  if (String(args[0]).endsWith("runner.log")) {
    logFd = fd;
  }
  return fd;
};
syncBuiltinESMExports();
const { validateRunner } = await import(${JSON.stringify(preflightUrl)});
await validateRunner();
fs.closeSync(logFd);
console.log("log after close");
process.stdout.write("stdout after close\\n");
process.stderr.write("stderr after close\\n");
fs.writeFileSync(${JSON.stringify(marker)}, "ok");
setImmediate(() => {
  throw new Error("fatal after EBADF");
});
`,
    );
    const child = childProcess.fork(script, [], {
      cwd: root,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.send({
      type: "authorize",
      base,
      rootId,
      token: "tok-ebadf",
      firstId: rootId,
    });
    const [code] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
    });
    assert.equal(fs.existsSync(marker), true, "runner must survive Writable log write errors");
    assert.equal(code, 1, "uncaughtExceptionMonitor write failure must not exit with code 7");
  },
);

nodeTest(
  "RunnerStandby.warm sets PI_PACKAGE_DIR without redundant tryAvailableSDKRoot reads while childEnvironment preserves pruned fallback",
  (t) => {
    const sdk = fs.realpathSync(packageRoot());
    const manifestPath = path.join(sdk, "package.json");
    const originalRead = defaultFs.readFileSync;
    let manifestReads = 0;
    const readMock = t.mock.method(
      defaultFs,
      "readFileSync",
      (...args: Parameters<typeof defaultFs.readFileSync>) => {
        if (
          String(args[0]).endsWith("package.json") &&
          path.resolve(String(args[0])) === manifestPath
        ) {
          manifestReads += 1;
        }
        return originalRead.apply(defaultFs, args);
      },
    );
    const forkMock = t.mock.method(childProcess, "fork");
    syncBuiltinESMExports();
    const runners = new RunnerStandby();
    const signal = new AbortController().signal;
    try {
      runners.update(0, "warm-once", signal);
      assert.equal(
        manifestReads,
        1,
        "RunnerStandby.warm should read package.json once via packageRoot()",
      );
      const pruned = path.join(text(process.env["HOME"]), "pruned-sdk-does-not-exist");
      const env = childEnvironment({
        sdk: pruned,
        agentDir: text(process.env["HOME"]),
        owner: "owner-pruned",
      });
      assert.notEqual(env["PI_PACKAGE_DIR"], pruned);
      assert.equal(fs.realpathSync(env["PI_PACKAGE_DIR"] ?? ""), sdk);
    } finally {
      runners.close();
      for (const { result } of forkMock.mock.calls) {
        if (result?.exitCode === null && result.signalCode === null) {
          result.kill("SIGKILL");
        }
      }
      forkMock.mock.restore();
      readMock.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "runner disposes prepared modelRuntime if SDK createAgentSessionRuntime throws before invoking childRuntime",
  async (t) => {
    const root = fs.mkdtempSync(
      path.join(text(process.env["HOME"]), "runner-pre-factory-dispose-"),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const base = path.join(root, "runs", "owner-pre-factory");
    const rootId = "55555555-5555-4555-8555-555555555555";
    const runDir = path.join(base, rootId);
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    fs.writeFileSync(
      path.join(agentDir, "extensions", "provider.js"),
      `import { fauxProvider } from "@earendil-works/pi-ai";
export default function (pi) {
  const model = fauxProvider({ provider: "pre-factory", models: [{ id: "m1", reasoning: false }] });
  pi.registerProvider(model.provider);
}
`,
    );

    const realSdkRoot = fs.realpathSync(packageRoot());
    const realSdkEntry = new URL(
      "dist/index.js",
      `file://${realSdkRoot.endsWith(path.sep) ? realSdkRoot : `${realSdkRoot}/`}`,
    ).href;
    const disposeLog = path.join(root, "dispose.log");
    const fakeSdk = path.join(root, "fake-sdk");
    fs.mkdirSync(path.join(fakeSdk, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeSdk, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
    );
    fs.writeFileSync(
      path.join(fakeSdk, "dist", "index.js"),
      `import * as fs from "node:fs";
import * as real from ${JSON.stringify(realSdkEntry)};
export * from ${JSON.stringify(realSdkEntry)};
export async function createAgentSessionServices(...args) {
  const services = await real.createAgentSessionServices(...args);
  const originalDispose = services.modelRuntime.dispose.bind(services.modelRuntime);
  services.modelRuntime.dispose = async () => {
    fs.appendFileSync(${JSON.stringify(disposeLog)}, "disposed\\n");
    await originalDispose();
    throw new Error("disposal error must not mask MissingSessionCwdError");
  };
  return services;
}
`,
    );

    const sessionManager = SessionManager.create(cwd, runDir);
    const sessionFile = sessionManager.getSessionFile();
    const header = sessionManager.getHeader();
    assert.ok(sessionFile !== undefined && header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { mode: 0o600 });
    fs.writeFileSync(
      path.join(base, "attachment.json"),
      JSON.stringify({ ...ownIdentity(), generation: "pre-factory", attached: true }),
    );
    fs.writeFileSync(
      path.join(runDir, "launch.json"),
      JSON.stringify({
        version: 1,
        id: rootId,
        rootId,
        owner: "owner-pre-factory",
        cwd,
        agentDir,
        sdk: fakeSdk,
        entry: runtimeEntry(),
        sessionFile,
        sessionId: sessionManager.getSessionId(),
        prompt: "hello",
        context: "fresh",
        provider: "pre-factory",
        model: "m1",
        thinking: "off",
        trusted: true,
        createdAt: Date.now(),
      }),
    );

    const runnerScript = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
    const child = childProcess.fork(runnerScript, [], {
      cwd: root,
      env: childEnvironment({ sdk: fakeSdk, agentDir, owner: "owner-pre-factory" }),
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
    });
    const exitPromise = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("exit", (code, signal) => resolve([code, signal]));
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });

    const preflightReply = new Promise<unknown>((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        reject(new Error(`runner exited before preflight verdict (${signal ?? String(code)})`)),
      );
    });
    child.send({
      cwd,
      agentDir,
      sdk: fakeSdk,
      entry: runtimeEntry(),
      trusted: true,
      choice: {
        kind: "native",
        input: { model: "pre-factory/m1" },
        thinking: "off",
      },
    });
    const verdict = await preflightReply;
    assert.ok(typeof verdict === "object" && verdict !== null && "model" in verdict);

    // Delete cwd after preflight so SDK createAgentSessionRuntime throws MissingSessionCwdError before calling childRuntime.
    fs.rmSync(cwd, { recursive: true, force: true });
    child.send({
      type: "authorize",
      base,
      rootId,
      token: "tok-pre-factory",
      firstId: rootId,
    });
    child.disconnect();

    const [exitCode] = await exitPromise;
    assert.equal(exitCode, 1);
    const result = json(fs.readFileSync(path.join(runDir, "result.json"), "utf8"));
    assert.equal(result["status"], "failed");
    assert.match(String(result["error"]), /Stored session working directory does not exist/u);
    assert.equal(
      fs.existsSync(disposeLog) ? fs.readFileSync(disposeLog, "utf8") : "",
      "disposed\n",
      "runner must dispose prepared.services.modelRuntime even if SDK rejects before invoking childRuntime",
    );
  },
);
