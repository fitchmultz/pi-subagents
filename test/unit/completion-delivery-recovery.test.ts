import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { enqueue, successor, write } from "../../src/agent/storage.ts";
import { startCompletionRunner } from "../support/completion-runner.ts";

nodeTest(
  "queued continuation waits for native settlement and runs once after a native wake",
  async (t) => {
    const runner = startCompletionRunner(t, {
      prefix: "settlement",
      provider: "settlement-test",
      prompt: "First delegated run",
      extension: ({ piAiUrl, workDir, controlDir }) => {
        const requests = path.join(workDir, "requests.log");
        const settling = path.join(controlDir, "settling");
        const deferredWake = path.join(controlDir, "deferred-wake");
        const input = path.join(controlDir, "input");
        const wake = path.join(controlDir, "wake");
        return `import * as fs from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
const control = ${JSON.stringify(controlDir)};
const requests = ${JSON.stringify(requests)};
const settling = ${JSON.stringify(settling)};
const deferredWake = ${JSON.stringify(deferredWake)};
const input = ${JSON.stringify(input)};
const wake = ${JSON.stringify(wake)};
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
`;
      },
    });

    const firstResult = await runner.waitForResult(runner.firstId);
    assert.equal(firstResult.status, "completed", `first run failed: ${runner.stderr()}`);
    assert.equal(runner.outputOf(runner.firstId), "FIRST_OK");

    fs.writeFileSync(runner.controlPath("wake"), "");
    await runner.waitForFile(runner.controlPath("settling"), "wake settlement barrier");
    const secondLaunch = successor(runner.base, runner.launch, "Second delegated run", {
      cwd: runner.launch.cwd,
    });
    assert.ok(secondLaunch);
    const secondId = secondLaunch.id;
    enqueue(runner.base, secondLaunch, { action: "run" });

    // A stale steer admission proves the actor read the command directory while settlement is held.
    write(path.join(runner.firstDir, "commands", "sync-steer.json"), {
      id: "sync-steer",
      runId: runner.firstId,
      action: "steer",
      prompt: "sync",
      createdAt: Date.now() + 60_000,
    });
    await runner.waitForFile(
      path.join(runner.firstDir, "admissions", "sync-steer.json"),
      "settlement command processing barrier",
    );
    const secondAdmission = path.join(runner.firstDir, "admissions", `${secondId}.json`);
    assert.equal(
      fs.existsSync(secondAdmission),
      false,
      "the queued continuation must not be admitted while native settlement is blocked",
    );

    fs.writeFileSync(runner.controlPath("release-settling"), "");
    await runner.waitForFile(runner.controlPath("deferred-wake"), "deferred custom wake preflight");
    assert.equal(
      fs.existsSync(secondAdmission),
      false,
      "the queued continuation must not be admitted while deferred wake preflight is blocked",
    );

    fs.writeFileSync(runner.controlPath("release-wake"), "");
    await runner.waitForFile(runner.controlPath("input"), "deferred sendUserMessage input hook");
    assert.equal(
      fs.existsSync(secondAdmission),
      false,
      "the queued continuation must not be admitted between deferred settlement actions",
    );

    fs.writeFileSync(runner.controlPath("release"), "");
    const secondResult = await runner.waitForResult(secondId);
    assert.equal(secondResult.status, "completed", `second run failed: ${runner.stderr()}`);
    assert.equal(runner.outputOf(secondId), "SECOND_OK");
    assert.deepEqual(
      fs.readFileSync(path.join(runner.workDir, "requests.log"), "utf8").trim().split("\n"),
      ["1:FIRST_OK", "2:WAKE_OK", "3:DEFERRED_WAKE_OK", "4:DEFERRED_USER_OK", "5:SECOND_OK"],
      "the wake, deferred actions, and queued continuation each produce one provider request",
    );
    assert.match(
      fs.readFileSync(runner.launch.sessionFile, "utf8"),
      /Deferred user/u,
      "the deferred user message must reach the child journal",
    );
    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill("SIGTERM");
      await runner.waitForExit();
    }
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

    const firstResult = await runner.waitForResult(runner.firstId);
    assert.equal(firstResult.status, "completed", `first run failed: ${runner.stderr()}`);

    fs.writeFileSync(runner.controlPath("wake"), "");
    await runner.waitForFile(runner.controlPath("settled"), "deferred queue");
    await runner.waitForFile(runner.controlPath("rejected"), "deferred action rejection");
    await runner.waitForFile(
      runner.controlPath("after-rejection"),
      "deferred rejection propagation",
    );

    const second = successor(runner.base, runner.launch, "Second delegated run");
    assert.ok(second);
    enqueue(runner.base, second, { action: "run" });
    const secondResult = await runner.waitForResult(second.id, 10_000);
    assert.equal(secondResult.status, "completed", `second run failed: ${runner.stderr()}`);
    assert.equal(runner.outputOf(second.id), "SECOND_OK");

    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill("SIGTERM");
    }
    await runner.waitForExit();
    const errors = runner.shutdownErrors();
    assert.ok(
      errors.some((error) => error.includes("malformed before_agent_start draft")),
      `deferred action rejection was not observed: ${JSON.stringify(errors)}`,
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(runner.controlPath("second-started")),
        false,
        "Official Pi abandons the remaining deferred action after the first rejects",
      );
    }
  },
);
