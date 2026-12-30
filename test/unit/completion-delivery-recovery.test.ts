import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  enqueue,
  ownerDirectory,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import { waitForOwnerExit } from "../../src/pi-intercom/broker/spawn.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { array, numberValue, record } from "../support/assertions.ts";
import { deferCleanup, killIfPresent, removeTempDir } from "../support/cleanup.ts";
nodeTest(
  "queued continuation waits for native settlement and runs once after a native wake",
  async (t) => {
    const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
    const sdk = fs.realpathSync(packageRoot());
    const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-settlement-"));
    const agentDir = path.join(workDir, "agent-dir");
    const cwd = path.join(workDir, "cwd");
    const controlDir = path.join(workDir, "control");
    fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(controlDir, { recursive: true });
    const requestsFile = path.join(workDir, "requests.log");
    const settlingFile = path.join(controlDir, "settling");
    const deferredWakeFile = path.join(controlDir, "deferred-wake");
    const inputFile = path.join(controlDir, "input");
    const wakeFile = path.join(controlDir, "wake");
    const owner = "owner-settlement";
    const base = ownerDirectory(agentDir, owner);
    const firstId = "run-first";
    const firstDir = runDirectory(base, firstId);
    const sessionFile = path.join(firstDir, "child.jsonl");
    fs.mkdirSync(firstDir, { recursive: true });
    fs.writeFileSync(sessionFile, "");
    write(path.join(base, "attachment.json"), {
      ...ownIdentity(),
      generation: "gen-settlement",
      attached: true,
    });
    const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
    fs.writeFileSync(
      fixtureFile,
      `import * as fs from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const control = ${JSON.stringify(controlDir)};
const requests = ${JSON.stringify(requestsFile)};
const settling = ${JSON.stringify(settlingFile)};
const deferredWake = ${JSON.stringify(deferredWakeFile)};
const input = ${JSON.stringify(inputFile)};
const wake = ${JSON.stringify(wakeFile)};
export default function (pi) {
  const outputs = ["FIRST_OK", "WAKE_OK", "DEFERRED_WAKE_OK", "DEFERRED_USER_OK", "SECOND_OK"];
  let calls = 0, wakeQueued = false, queued = false, deferredStarted = false, inputBlocked = false;
  const waitForControl = (name) => new Promise((resolve) => {
    const file = join(control, name);
    const check = () => {
      if (!fs.existsSync(file)) return;
      fs.unwatchFile(file, check);
      resolve();
    };
    fs.watchFile(file, { interval: 25, persistent: false }, check);
    check();
  });
  const provider = fauxProvider({ provider: "settlement-test", models: [{ id: "m1", reasoning: false }] });
  provider.setResponses(Array.from({ length: 5 }, () => () => {
    const call = ++calls;
    const output = outputs[call - 1] ?? "UNEXPECTED";
    fs.appendFileSync(requests, call + ":" + output + "\\n");
    return fauxAssistantMessage(output);
  }));
  pi.registerProvider(provider.provider);
  pi.on("session_start", () => {
    void waitForControl("wake").then(() => {
      fs.rmSync(wake, { force: true });
      wakeQueued = true;
      pi.sendMessage({ customType: "wake", content: "Independent wake", display: false }, { triggerTurn: true });
    });
  });
  pi.on("before_agent_start", async (event) => {
    if (deferredStarted || event.messageType !== "custom" || event.message.customType !== "deferred-wake") return;
    deferredStarted = true;
    const released = waitForControl("release-wake");
    fs.writeFileSync(deferredWake, "");
    await released;
  });
  pi.on("input", async (event) => {
    if (event.text !== "Deferred user" || inputBlocked) return;
    inputBlocked = true;
    const released = waitForControl("release");
    fs.writeFileSync(input, "");
    await released;
  });
  pi.on("agent_settled", async () => {
    if (!wakeQueued || queued) return;
    queued = true;
    const released = waitForControl("release-settling");
    fs.writeFileSync(settling, "");
    await released;
    pi.sendMessage({ customType: "deferred-wake", content: "Deferred wake", display: false }, { triggerTurn: true });
    pi.sendUserMessage("Deferred user");
  });
}
`,
    );
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [fixtureFile],
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    const launch = {
      ...usageLaunch(sessionFile),
      id: firstId,
      rootId: firstId,
      owner,
      cwd,
      agentDir,
      sdk,
      entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      trusted: true,
      provider: "settlement-test",
      model: "m1",
      prompt: "First delegated run",
    };
    write(path.join(firstDir, "launch.json"), launch);
    enqueue(base, launch, { action: "run" });
    const runtimeDir = fs.mkdtempSync(
      path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
    );
    const child = spawn(process.execPath, [runnerPath, base, firstId, "tok-settlement", firstId], {
      cwd,
      env: { ...childEnvironment(launch), PI_INTERCOM_RUNTIME_DIR: runtimeDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    cleanupCompletionRunner(t, child, workDir, runtimeDir);
    const waitForFile = (file: string, label: string) =>
      t.waitFor(
        () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
        { timeout: 15_000 },
      );
    const resultOf = (id: string) =>
      record(JSON.parse(fs.readFileSync(path.join(base, id, "result.json"), "utf8")));
    const outputOf = (id: string) => fs.readFileSync(path.join(base, id, "output.txt"), "utf8");

    await waitForFile(path.join(firstDir, "result.json"), "first result.json");
    assert.equal(resultOf(firstId)["status"], "completed", `first run failed: ${stderr}`);
    assert.equal(outputOf(firstId), "FIRST_OK");
    fs.writeFileSync(wakeFile, "");
    await waitForFile(settlingFile, "wake settlement barrier");
    const secondLaunch = successor(base, launch, "Second delegated run", { cwd });
    assert.ok(secondLaunch);
    const secondId = secondLaunch.id;
    const secondDir = runDirectory(base, secondId);
    enqueue(base, secondLaunch, { action: "run" });
    // A stale steer admission proves the actor read the command directory while settlement is held.
    write(path.join(base, firstId, "commands", "sync-steer.json"), {
      id: "sync-steer",
      runId: firstId,
      action: "steer",
      prompt: "sync",
      createdAt: Date.now() + 60_000,
    });
    await waitForFile(
      path.join(base, firstId, "admissions", "sync-steer.json"),
      "settlement command processing barrier",
    );
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted while native settlement is blocked",
    );
    fs.writeFileSync(path.join(controlDir, "release-settling"), "");
    await waitForFile(deferredWakeFile, "deferred custom wake preflight");
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted while deferred wake preflight is blocked",
    );
    fs.writeFileSync(path.join(controlDir, "release-wake"), "");
    await waitForFile(inputFile, "deferred sendUserMessage input hook");
    assert.equal(
      fs.existsSync(path.join(base, firstId, "admissions", `${secondId}.json`)),
      false,
      "the queued continuation must not be admitted between deferred settlement actions",
    );
    fs.writeFileSync(path.join(controlDir, "release"), "");
    await waitForFile(path.join(secondDir, "result.json"), "second result.json");
    assert.equal(resultOf(secondId)["status"], "completed", `second run failed: ${stderr}`);
    assert.equal(outputOf(secondId), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(requestsFile, "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:WAKE_OK", "3:DEFERRED_WAKE_OK", "4:DEFERRED_USER_OK", "5:SECOND_OK"],
      "the wake, deferred actions, and queued continuation each produce one provider request",
    );
    assert.match(
      fs.readFileSync(sessionFile, "utf8"),
      /Deferred user/,
      "the deferred user message must reach the child journal",
    );
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  },
);

nodeTest(
  "stop during independent native input preflight does not submit the continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "stop-native-input",
      provider: "stop-native-input-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, controlDir }) => `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const control = ${JSON.stringify(controlDir)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-native-input-test", models: [{ id: "m1", reasoning: true }] });
  provider.setResponses([
    fauxAssistantMessage("FIRST_OK"),
    () => {
      fs.writeFileSync(control + "/extra-model-call", "");
      return fauxAssistantMessage("UNEXPECTED");
    },
  ]);
  pi.registerProvider(provider.provider);
  let releaseInput;
  const gate = new Promise((resolve) => { releaseInput = resolve; });
  let reachedAfterInput;
  const afterInput = new Promise((resolve) => { reachedAfterInput = resolve; });
  let reachedSettled;
  const settled = new Promise((resolve) => { reachedSettled = resolve; });
  let wakeBlocked = false;
  pi.on("thinking_level_select", ({ level }) => {
    if (level === "low") pi.sendUserMessage("Blocked native wake");
  });
  pi.on("input", async (event) => {
    if (event.text === "Blocked continuation") {
      fs.writeFileSync(control + "/unexpected-submit", "");
      return;
    }
    if (event.text !== "Blocked native wake" || wakeBlocked) return;
    wakeBlocked = true;
    fs.writeFileSync(control + "/input", "");
    await gate;
    fs.writeFileSync(control + "/after-input", "");
    reachedAfterInput();
  });
  pi.on("agent_settled", () => {
    if (!wakeBlocked) return;
    fs.writeFileSync(control + "/settled", "");
    reachedSettled();
  });
  pi.on("session_shutdown", async () => {
    if (!wakeBlocked) return;
    releaseInput();
    // Fitch Pi closes turn admission before session_shutdown.
    await (process.env.PI_COMPAT_HOST === "fork" ? afterInput : settled);
  });
}
`,
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(runner.resultOf(runner.firstId)["status"], "completed", runner.stderr());
    assert.equal(runner.outputOf(runner.firstId), "FIRST_OK");
    // Updating effort during this admission lets a native hook start an independent prompt.
    const second = successor(runner.base, runner.launch, "Blocked continuation", {
      thinking: "low",
    });
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(
      path.join(runner.controlDir, "input"),
      "independent native input preflight",
    );
    assert.ok(fs.existsSync(path.join(runner.firstDir, "admissions", `${second.id}.json`)));
    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(path.join(secondDir, "result.json"), "stopped result.json");
    assert.equal(runner.resultOf(second.id)["status"], "stopped", runner.stderr());
    await t.waitFor(() => assert.equal(runner.child.exitCode, 0, runner.stderr()), {
      timeout: 10_000,
    });
    await runner.waitForFile(path.join(runner.controlDir, "after-input"), "released native input");
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      await runner.waitForFile(
        path.join(runner.controlDir, "settled"),
        "refused native wake settlement",
      );
    }
    assert.equal(fs.existsSync(path.join(runner.controlDir, "unexpected-submit")), false);
    assert.equal(fs.existsSync(path.join(runner.controlDir, "extra-model-call")), false);
  },
);

interface CompletionRunner {
  readonly workDir: string;
  readonly controlDir: string;
  readonly base: string;
  readonly firstId: string;
  readonly firstDir: string;
  readonly token: string;
  readonly launch: ReturnType<typeof usageLaunch>;
  readonly child: ReturnType<typeof spawn>;
  readonly stderr: () => string;
  readonly waitForFile: (file: string, label: string, timeout?: number) => Promise<void>;
  readonly resultOf: (id: string) => Record<string, unknown>;
  readonly outputOf: (id: string) => string;
}

function cleanupCompletionRunner(
  t: TestContext,
  child: ChildProcess,
  workDir: string,
  runtimeDir: string,
): void {
  deferCleanup(t, () => removeTempDir(`${runtimeDir}-agents`));
  deferCleanup(t, () => removeTempDir(runtimeDir));
  deferCleanup(t, () => removeTempDir(workDir));
  deferCleanup(t, async () => {
    const broker = readBrokerOwner(path.join(runtimeDir, "broker.pid"));
    if (broker.kind === "live") {
      killIfPresent(broker.pid);
      assert.ok(await waitForOwnerExit(broker, 5000), "fixture broker did not exit");
    }
  });
  deferCleanup(t, async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });
}

function startCompletionRunner(
  t: TestContext,
  options: {
    readonly prefix: string;
    readonly provider: string;
    readonly prompt: string;
    readonly settings?: Record<string, unknown>;
    readonly extension: (paths: {
      readonly piAiUrl: string;
      readonly workDir: string;
      readonly controlDir: string;
      readonly base: string;
      readonly firstId: string;
      readonly firstDir: string;
      readonly token: string;
    }) => string;
  },
): CompletionRunner {
  const runnerPath = fileURLToPath(new URL("../../src/agent/runner.ts", import.meta.url));
  const sdk = fs.realpathSync(packageRoot());
  const piAiUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))).href;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `runner-${options.prefix}-`));
  const agentDir = path.join(workDir, "agent-dir");
  const cwd = path.join(workDir, "cwd");
  const controlDir = path.join(workDir, "control");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  const owner = `owner-${options.prefix}`;
  const base = ownerDirectory(agentDir, owner);
  const firstId = `run-${options.prefix}-first`;
  const firstDir = runDirectory(base, firstId);
  const token = `tok-${options.prefix}`;
  const fixtureFile = path.join(agentDir, "extensions", "fixture.mjs");
  fs.writeFileSync(
    fixtureFile,
    options.extension({ piAiUrl, workDir, controlDir, base, firstId, firstDir, token }),
  );
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [fixtureFile],
      compaction: { enabled: false },
      retry: { enabled: false },
      ...options.settings,
    }),
  );
  const sessionFile = path.join(firstDir, "child.jsonl");
  fs.mkdirSync(firstDir, { recursive: true });
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: `gen-${options.prefix}`,
    attached: true,
  });
  const launch = {
    ...usageLaunch(sessionFile),
    id: firstId,
    rootId: firstId,
    owner,
    cwd,
    agentDir,
    sdk,
    entry: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
    trusted: true,
    provider: options.provider,
    model: "m1",
    prompt: options.prompt,
  };
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "session", version: 3, id: launch.sessionId, timestamp: new Date().toISOString(), cwd })}\n`,
  );
  write(path.join(firstDir, "launch.json"), launch);
  enqueue(base, launch, { action: "run" });
  const runtimeDir = fs.mkdtempSync(
    path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "pi-rd-"),
  );
  const child = spawn(process.execPath, [runnerPath, base, firstId, token, firstId], {
    cwd,
    env: {
      ...childEnvironment(launch),
      PI_INTERCOM_RUNTIME_DIR: runtimeDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  cleanupCompletionRunner(t, child, workDir, runtimeDir);
  return {
    workDir,
    controlDir,
    base,
    firstId,
    firstDir,
    token,
    launch,
    child,
    stderr: () => stderr,
    waitForFile: (file, label, timeout = 15_000) =>
      t.waitFor(
        () => assert.equal(fs.existsSync(file), true, `${label} not written yet: ${stderr}`),
        { timeout },
      ),
    resultOf: (id) =>
      record(JSON.parse(fs.readFileSync(path.join(base, id, "result.json"), "utf8"))),
    outputOf: (id) => fs.readFileSync(path.join(base, id, "output.txt"), "utf8"),
  };
}

nodeTest(
  "agent_end follow-up starting a second native turn does not stall the next continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "agent-end-followup",
      provider: "agent-end-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, workDir }) => {
        const requests = path.join(workDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({ provider: "agent-end-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  const outputs = ["FIRST_OK", "FOLLOWUP_OK", "SECOND_OK"];
  provider.setResponses(Array.from({ length: 6 }, () => () => {
    const call = ++calls;
    const output = outputs[call - 1] ?? "UNEXPECTED";
    fs.appendFileSync(requests, call + ":" + output + "\\n");
    return fauxAssistantMessage(output);
  }));
  pi.registerProvider(provider.provider);
  let followUpQueued = false;
  pi.on("agent_end", () => {
    if (followUpQueued) return;
    followUpQueued = true;
    pi.sendMessage({ customType: "agent-end-followup", content: "After agent end", display: false }, { triggerTurn: true });
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId)["status"],
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(path.join(secondDir, "result.json"), "second result.json");
    assert.equal(
      runner.resultOf(second.id)["status"],
      "completed",
      `second run failed: ${runner.stderr()}`,
    );
    assert.equal(runner.outputOf(second.id), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(path.join(runner.workDir, "requests.log"), "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:FOLLOWUP_OK", "3:SECOND_OK"],
      "the agent_end follow-up completes inside the same settlement before the continuation runs",
    );
  },
);

nodeTest(
  "a failing first deferred action does not wedge the next queued continuation",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "deferred-reject",
      provider: "deferred-reject-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const wake = path.join(controlDir, "wake");
        const settled = path.join(controlDir, "settled");
        const rejected = path.join(controlDir, "rejected");
        const afterRejection = path.join(controlDir, "after-rejection");
        const secondStarted = path.join(controlDir, "second-started");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const wake = ${JSON.stringify(wake)};
const settled = ${JSON.stringify(settled)};
const rejected = ${JSON.stringify(rejected)};
const afterRejection = ${JSON.stringify(afterRejection)};
const secondStarted = ${JSON.stringify(secondStarted)};
export default function (pi) {
  const provider = fauxProvider({ provider: "deferred-reject-test", models: [{ id: "m1", reasoning: false }] });
  const reply = (context) => {
    const text = JSON.stringify(context.messages.at(-1)?.content ?? "");
    if (text.includes("First delegated run")) return fauxAssistantMessage("FIRST_OK");
    if (text.includes("Native wake")) return fauxAssistantMessage("WAKE_OK");
    if (text.includes("Second deferred")) return fauxAssistantMessage("DEFERRED_TWO_OK");
    if (text.includes("Second delegated run")) return fauxAssistantMessage("SECOND_OK");
    return fauxAssistantMessage("UNEXPECTED");
  };
  provider.setResponses(Array.from({ length: 10 }, () => reply));
  pi.registerProvider(provider.provider);
  let wakeQueued = false, queued = false;
  pi.on("session_start", () => {
    const check = () => {
      if (!fs.existsSync(wake)) return;
      fs.unwatchFile(wake, check);
      fs.rmSync(wake, { force: true });
      wakeQueued = true;
      pi.sendUserMessage("Native wake");
    };
    fs.watchFile(wake, { interval: 25, persistent: false }, check);
    check();
    pi.on("session_shutdown", () => fs.unwatchFile(wake, check));
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType === "custom" && event.message?.customType === "second-deferred") {
      fs.writeFileSync(secondStarted, "");
    }
    if (event.messageType !== "custom" || event.message?.customType !== "failing-deferred") return;
    Object.defineProperty(event.systemPromptOptions, "selectedTools", {
      configurable: true,
      get() {
        fs.writeFileSync(rejected, "");
        setImmediate(() => fs.writeFileSync(afterRejection, ""));
        throw new Error("malformed before_agent_start draft");
      },
    });
  });
  pi.on("agent_settled", () => {
    if (!wakeQueued || queued) return;
    queued = true;
    fs.writeFileSync(settled, "");
    pi.sendMessage({ customType: "failing-deferred", content: "Failing deferred", display: false }, { triggerTurn: true });
    pi.sendMessage({ customType: "second-deferred", content: "Second deferred", display: false }, { triggerTurn: true });
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId)["status"],
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    fs.writeFileSync(path.join(runner.controlDir, "wake"), "");
    await runner.waitForFile(path.join(runner.controlDir, "settled"), "deferred queue");
    await runner.waitForFile(path.join(runner.controlDir, "rejected"), "deferred action rejection");
    await runner.waitForFile(
      path.join(runner.controlDir, "after-rejection"),
      "deferred rejection propagation",
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "second-started")),
        false,
        "Official Pi abandons the remaining deferred action after the first rejects",
      );
    }
    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(path.join(secondDir, "result.json"), "second result.json", 10_000);
    assert.equal(
      runner.resultOf(second.id)["status"],
      "completed",
      `second run failed: ${runner.stderr()}`,
    );
    assert.equal(runner.outputOf(second.id), "SECOND_OK");
    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill("SIGTERM");
    }
    await t.waitFor(
      () =>
        assert.ok(
          runner.child.exitCode !== null || runner.child.signalCode !== null,
          `runner did not exit: ${runner.stderr()}`,
        ),
      { timeout: 10_000 },
    );
    const shutdown = record(
      JSON.parse(
        fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
      ),
    );
    assert.ok(Array.isArray(shutdown["errors"]), "shutdown record must contain observed errors");
    assert.ok(
      shutdown["errors"].some(
        (error) =>
          typeof error === "string" && error.includes("malformed before_agent_start draft"),
      ),
      `deferred action rejection was not observed: ${JSON.stringify(shutdown["errors"])}`,
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "second-started")),
        false,
        "Official Pi abandons the remaining deferred action after the first rejects",
      );
    }
  },
);

nodeTest(
  "stop during the delegated prompt's own input hook exits stopped without corrupting shutdown",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "stop-self-input",
      provider: "stop-self-input-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const input = path.join(controlDir, "input");
        const resolved = path.join(controlDir, "resolved");
        const beforeStart = path.join(controlDir, "before-start");
        const afterInput = path.join(controlDir, "after-input");
        const settled = path.join(controlDir, "settled");
        const extraCall = path.join(controlDir, "extra-model-call");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const input = ${JSON.stringify(input)};
const resolved = ${JSON.stringify(resolved)};
const beforeStart = ${JSON.stringify(beforeStart)};
const afterInput = ${JSON.stringify(afterInput)};
const settled = ${JSON.stringify(settled)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-self-input-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return fauxAssistantMessage(calls === 1 ? "FIRST_OK" : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let releaseInput;
  const gate = new Promise((resolve) => { releaseInput = resolve; });
  let reachedAfterInput;
  const afterInputReached = new Promise((resolve) => { reachedAfterInput = resolve; });
  let reachedSettled;
  const settledReached = new Promise((resolve) => { reachedSettled = resolve; });
  let blocked = false;
  pi.on("input", async (event) => {
    if (event.text !== "Blocked continuation" || blocked) return;
    blocked = true;
    fs.writeFileSync(input, "");
    await gate;
    fs.writeFileSync(resolved, "");
  });
  pi.on("input", (event) => {
    if (!blocked || event.text !== "Blocked continuation") return;
    fs.writeFileSync(afterInput, "");
    reachedAfterInput();
  });
  pi.on("before_agent_start", () => {
    if (!blocked) return;
    fs.writeFileSync(beforeStart, "");
  });
  pi.on("agent_settled", () => {
    if (!blocked) return;
    fs.writeFileSync(settled, "");
    reachedSettled();
  });
  pi.on("session_shutdown", async () => {
    if (!blocked) return;
    releaseInput();
    // Official Pi runs the late preflight and settles the aborted turn; Fitch Pi closes turn
    // admission before session_shutdown, so its late input preflight is the deepest path.
    await (process.env.PI_COMPAT_HOST === "fork" ? afterInputReached : settledReached);
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
    assert.equal(
      runner.resultOf(runner.firstId)["status"],
      "completed",
      `first run failed: ${runner.stderr()}`,
    );
    const journalAssistantTurns = () =>
      fs
        .readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => record(JSON.parse(line)))
        .filter(
          (entry) =>
            entry["message"] !== undefined && record(entry["message"])["role"] === "assistant",
        ).length;
    const turnsBefore = journalAssistantTurns();
    const second = successor(runner.base, runner.launch, "Blocked continuation");
    assert.ok(second);
    const secondDir = runDirectory(runner.base, second.id);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(
      path.join(runner.controlDir, "input"),
      "delegated prompt input preflight",
    );
    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(path.join(secondDir, "result.json"), "stopped result.json", 10_000);
    assert.equal(
      runner.resultOf(second.id)["status"],
      "stopped",
      `stop result failed: ${runner.stderr()}`,
    );
    await runner.waitForFile(path.join(runner.controlDir, "resolved"), "released input hook");
    await runner.waitForFile(path.join(runner.controlDir, "after-input"), "late input preflight");
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      await runner.waitForFile(path.join(runner.controlDir, "settled"), "late prompt settlement");
    }
    await t.waitFor(
      () =>
        assert.ok(
          runner.child.exitCode !== null || runner.child.signalCode !== null,
          `runner did not exit after stop: ${runner.stderr()}`,
        ),
      { timeout: 10_000 },
    );
    assert.equal(
      runner.child.exitCode,
      0,
      `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(path.join(runner.controlDir, "before-start")),
        true,
        `the late before_agent_start path was not reached: ${runner.stderr()}`,
      );
    }
    const shutdown = record(
      JSON.parse(
        fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
      ),
    );
    assert.deepEqual(shutdown["errors"], [], `stop shutdown recorded errors: ${runner.stderr()}`);
    assert.equal(
      journalAssistantTurns(),
      turnsBefore,
      `the stopped continuation must not reach the model: ${runner.stderr()}`,
    );
    assert.doesNotMatch(
      fs.readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8"),
      /Blocked continuation/u,
      "the stopped continuation must not be committed to the journal",
    );
    assert.equal(
      fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
      false,
      "the stopped continuation must not call the model",
    );
  },
);

nodeTest(
  "stopping a streaming delegated turn preserves committed partial output and usage",
  async (t) => {
    const full = "streamed-partial-output-".repeat(300);
    const runner = startCompletionRunner(t, {
      prefix: "stop-streaming",
      provider: "stop-streaming-test",
      prompt: "Streaming delegated run",
      extension: ({ piAiUrl, controlDir }) => {
        const streaming = path.join(controlDir, "streaming");
        const requests = path.join(controlDir, "requests.log");
        return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const full = ${JSON.stringify(full)};
const streaming = ${JSON.stringify(streaming)};
const requests = ${JSON.stringify(requests)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "stop-streaming-test",
    models: [{ id: "m1", reasoning: false }],
    tokensPerSecond: 50,
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    fs.appendFileSync(requests, calls + "\\n");
    return fauxAssistantMessage(calls === 1 ? full : "UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  let marked = false;
  pi.on("message_update", (event) => {
    if (marked || event.assistantMessageEvent?.type !== "text_delta") return;
    marked = true;
    fs.writeFileSync(streaming, "");
  });
}
`;
      },
    });
    await runner.waitForFile(path.join(runner.controlDir, "streaming"), "first streamed delta");
    enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
    await runner.waitForFile(
      path.join(runner.firstDir, "result.json"),
      "stopped result.json",
      10_000,
    );
    const result = runner.resultOf(runner.firstId);
    assert.equal(result["status"], "stopped", `stop result failed: ${runner.stderr()}`);
    const output = runner.outputOf(runner.firstId);
    assert.ok(
      output.length > 0,
      `stopped streaming turn must preserve partial output: ${runner.stderr()}`,
    );
    assert.ok(full.startsWith(output), "partial output must be a prefix of the committed response");
    assert.ok(output.length < full.length, "stopped streaming turn must not finish the response");
    assert.equal(result["accountingError"], undefined);
    assert.equal(result["accountingPending"], undefined);
    assert.ok(
      typeof result["terminalEntryId"] === "string" && result["terminalEntryId"].length > 0,
      "the aborted assistant message must be the committed terminal entry",
    );
    const contributions = array(result["contributions"]);
    assert.equal(contributions.length, 1, "the aborted assistant turn must carry its usage");
    const usage = record(record(contributions[0])["usage"]);
    assert.ok(
      numberValue(usage["output"]) > 0,
      "aborted assistant usage must include output tokens",
    );
    assert.ok(numberValue(usage["totalTokens"]) > 0, "aborted assistant usage must include totals");
    assert.equal(
      fs.readFileSync(path.join(runner.controlDir, "requests.log"), "utf8"),
      "1\n",
      "the stopped streaming turn must not issue another model request",
    );
  },
);

nodeTest("stopping during retry backoff preserves the committed provider error", async (t) => {
  const providerError = "429 too many requests: quota reached";
  const runner = startCompletionRunner(t, {
    prefix: "stop-retry",
    provider: "stop-retry-test",
    prompt: "Retrying delegated run",
    settings: {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
    },
    extension: ({ piAiUrl, controlDir }) => {
      const errorSeen = path.join(controlDir, "error-seen");
      const extraCall = path.join(controlDir, "extra-model-call");
      return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const errorSeen = ${JSON.stringify(errorSeen)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({ provider: "stop-retry-test", models: [{ id: "m1", reasoning: false }] });
  let calls = 0;
  provider.setResponses(Array.from({ length: 3 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: ${JSON.stringify(providerError)} })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  pi.on("agent_end", (event) => {
    if (fs.existsSync(errorSeen)) return;
    for (const message of event.messages) {
      if (message.role === "assistant" && message.stopReason === "error") {
        fs.writeFileSync(errorSeen, message.errorMessage ?? "");
      }
    }
  });
}
`;
    },
  });
  await runner.waitForFile(path.join(runner.controlDir, "error-seen"), "provider error");
  enqueue(runner.base, runner.launch, { action: "stop", actorToken: runner.token });
  await runner.waitForFile(
    path.join(runner.firstDir, "result.json"),
    "stopped result.json",
    10_000,
  );
  const result = runner.resultOf(runner.firstId);
  assert.equal(result["status"], "stopped", `stop result failed: ${runner.stderr()}`);
  assert.equal(
    result["error"],
    providerError,
    `stop must preserve the committed provider error: ${runner.stderr()}`,
  );
  assert.equal(
    fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
    false,
    `stop during backoff must not issue a retry: ${runner.stderr()}`,
  );
  await t.waitFor(
    () =>
      assert.ok(
        runner.child.exitCode !== null || runner.child.signalCode !== null,
        `runner did not exit after stop: ${runner.stderr()}`,
      ),
    { timeout: 10_000 },
  );
  assert.equal(
    runner.child.exitCode,
    0,
    `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
  );
});

nodeTest("Stop cancels native preflight compaction before any model request", async (t) => {
  const large = "y".repeat(4000);
  const runner = startCompletionRunner(t, {
    prefix: "stop-compact",
    provider: "stop-compact-test",
    prompt: `First delegated run ${"x".repeat(4000)}`,
    settings: {
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
    },
    extension: ({ piAiUrl, controlDir }) => {
      const compactionReady = path.join(controlDir, "compaction-ready");
      const compactionCancelled = path.join(controlDir, "compaction-cancelled");
      const extraCall = path.join(controlDir, "extra-model-call");
      return `import * as fs from "node:fs";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const compactionReady = ${JSON.stringify(compactionReady)};
const compactionCancelled = ${JSON.stringify(compactionCancelled)};
const extraCall = ${JSON.stringify(extraCall)};
export default function (pi) {
  const provider = fauxProvider({
    provider: "stop-compact-test",
    models: [{ id: "m1", reasoning: false, contextWindow: 512, maxTokens: 128 }],
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage(${JSON.stringify(large)}, { stopReason: "aborted" })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  pi.on("session_before_compact", async ({ signal }) => {
    fs.writeFileSync(compactionReady, "");
    if (!signal.aborted) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
  });
  pi.on("session_compact_failed", (event) => {
    fs.writeFileSync(compactionCancelled, JSON.stringify(event));
  });
}
`;
    },
  });
  await runner.waitForFile(path.join(runner.firstDir, "result.json"), "first result.json");
  const second = successor(runner.base, runner.launch, "Blocked continuation");
  assert.ok(second);
  const secondDir = runDirectory(runner.base, second.id);
  enqueue(runner.base, second, { action: "run" });
  await runner.waitForFile(
    path.join(runner.controlDir, "compaction-ready"),
    "native preflight compaction",
  );
  enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
  await runner.waitForFile(path.join(secondDir, "result.json"), "stopped result.json", 10_000);
  assert.equal(
    runner.resultOf(second.id)["status"],
    "stopped",
    `stop result failed: ${runner.stderr()}`,
  );
  await t.waitFor(
    () =>
      assert.ok(
        runner.child.exitCode !== null || runner.child.signalCode !== null,
        `runner did not exit after stop: ${runner.stderr()}`,
      ),
    { timeout: 10_000 },
  );
  assert.equal(
    runner.child.exitCode,
    0,
    `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
  );
  const cancelled = record(
    JSON.parse(fs.readFileSync(path.join(runner.controlDir, "compaction-cancelled"), "utf8")),
  );
  assert.equal(cancelled["reason"], "threshold");
  assert.equal(cancelled["aborted"], true);
  assert.equal(
    fs.existsSync(path.join(runner.controlDir, "extra-model-call")),
    false,
    `cancelled compaction must not call the model: ${runner.stderr()}`,
  );
  assert.doesNotMatch(
    fs.readFileSync(path.join(runner.firstDir, "child.jsonl"), "utf8"),
    /"type":"compaction"/u,
    "cancelled compaction must not append a compaction entry",
  );
  const shutdown = record(
    JSON.parse(
      fs.readFileSync(path.join(runner.firstDir, `shutdown-${runner.token}.json`), "utf8"),
    ),
  );
  assert.deepEqual(shutdown["errors"], [], `stop shutdown recorded errors: ${runner.stderr()}`);
});
