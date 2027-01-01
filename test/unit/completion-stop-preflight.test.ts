import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { enqueue, successor } from "../../src/agent/storage.ts";
import { record } from "../support/assertions.ts";
import { startCompletionRunner } from "../support/completion-runner.ts";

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

    const firstResult = await runner.waitForResult(runner.firstId);
    assert.equal(firstResult.status, "completed", runner.stderr());
    assert.equal(runner.outputOf(runner.firstId), "FIRST_OK");

    // Updating effort during this admission lets a native hook start an independent prompt.
    const second = successor(runner.base, runner.launch, "Blocked continuation", {
      thinking: "low",
    });
    assert.ok(second);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(runner.controlPath("input"), "independent native input preflight");
    assert.ok(fs.existsSync(path.join(runner.firstDir, "admissions", `${second.id}.json`)));

    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    const stopped = await runner.waitForResult(second.id);
    assert.equal(stopped.status, "stopped", runner.stderr());
    await runner.waitForExit();
    assert.equal(runner.child.exitCode, 0, runner.stderr());
    assert.equal(
      fs.existsSync(runner.controlPath("after-input")),
      true,
      `released native input not written: ${runner.stderr()}`,
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(runner.controlPath("settled")),
        true,
        `refused native wake settlement not written: ${runner.stderr()}`,
      );
    }
    assert.equal(fs.existsSync(runner.controlPath("unexpected-submit")), false);
    assert.equal(fs.existsSync(runner.controlPath("extra-model-call")), false);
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

    const firstResult = await runner.waitForResult(runner.firstId);
    assert.equal(firstResult.status, "completed", `first run failed: ${runner.stderr()}`);
    const assistantTurns = () =>
      SessionManager.open(runner.launch.sessionFile)
        .getBranch()
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;
    const turnsBefore = assistantTurns();

    const second = successor(runner.base, runner.launch, "Blocked continuation");
    assert.ok(second);
    enqueue(runner.base, second, { action: "run" });
    await runner.waitForFile(runner.controlPath("input"), "delegated prompt input preflight");

    enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
    const stopped = await runner.waitForResult(second.id, 10_000);
    assert.equal(stopped.status, "stopped", `stop result failed: ${runner.stderr()}`);
    await runner.waitForExit();
    assert.equal(
      runner.child.exitCode,
      0,
      `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
    );
    assert.equal(
      fs.existsSync(runner.controlPath("resolved")),
      true,
      `released input hook not written: ${runner.stderr()}`,
    );
    assert.equal(
      fs.existsSync(runner.controlPath("after-input")),
      true,
      `late input preflight not written: ${runner.stderr()}`,
    );
    if (process.env["PI_COMPAT_HOST"] !== "fork") {
      assert.equal(
        fs.existsSync(runner.controlPath("settled")),
        true,
        `late prompt settlement not written: ${runner.stderr()}`,
      );
      assert.equal(
        fs.existsSync(runner.controlPath("before-start")),
        true,
        `the late before_agent_start path was not reached: ${runner.stderr()}`,
      );
    }
    assert.deepEqual(
      runner.shutdownErrors(),
      [],
      `stop shutdown recorded errors: ${runner.stderr()}`,
    );
    assert.equal(
      assistantTurns(),
      turnsBefore,
      `the stopped continuation must not reach the model: ${runner.stderr()}`,
    );
    assert.doesNotMatch(
      fs.readFileSync(runner.launch.sessionFile, "utf8"),
      /Blocked continuation/u,
      "the stopped continuation must not be committed to the journal",
    );
    assert.equal(
      fs.existsSync(runner.controlPath("extra-model-call")),
      false,
      "the stopped continuation must not call the model",
    );
  },
);

nodeTest("Stop cancels native preflight compaction before any model request", async (t) => {
  const runner = startCompletionRunner(t, {
    prefix: "stop-compact",
    provider: "stop-compact-test",
    // Put the threshold-crossing text in the user turn. Both SDKs can then compact even
    // when they omit the aborted reply from the estimate.
    prompt: `First delegated run ${"Context to compact. ".repeat(500)}`,
    settings: {
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 15_384, keepRecentTokens: 1 },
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
    models: [{ id: "m1", reasoning: false, contextWindow: 16_384, maxTokens: 128 }],
  });
  let calls = 0;
  provider.setResponses(Array.from({ length: 4 }, () => () => {
    calls++;
    if (calls > 1) fs.writeFileSync(extraCall, "");
    return calls === 1
      ? fauxAssistantMessage("Aborted.", { stopReason: "aborted" })
      : fauxAssistantMessage("UNEXPECTED");
  }));
  pi.registerProvider(provider.provider);
  // A single user entry and an aborted response do not provide a legal cut on both SDKs.
  pi.on("before_agent_start", () => calls === 0
    ? { message: { customType: "seed", content: "Seed prior context.", display: false } }
    : undefined);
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

  await runner.waitForResult(runner.firstId);
  const second = successor(runner.base, runner.launch, "Blocked continuation");
  assert.ok(second);
  enqueue(runner.base, second, { action: "run" });
  await runner.waitForFile(runner.controlPath("compaction-ready"), "native preflight compaction");
  assert.equal(
    fs.existsSync(runner.controlPath("extra-model-call")),
    false,
    "compaction starts before the continuation reaches the model",
  );

  enqueue(runner.base, second, { action: "stop", actorToken: runner.token });
  const stopped = await runner.waitForResult(second.id, 10_000);
  assert.equal(stopped.status, "stopped", `stop result failed: ${runner.stderr()}`);
  await runner.waitForExit();
  assert.equal(
    runner.child.exitCode,
    0,
    `stop exited with ${String(runner.child.exitCode)}/${String(runner.child.signalCode)}: ${runner.stderr()}`,
  );
  const cancelled = record(
    JSON.parse(fs.readFileSync(runner.controlPath("compaction-cancelled"), "utf8")),
  );
  assert.equal(cancelled["reason"], "threshold");
  assert.equal(cancelled["aborted"], true);
  assert.equal(
    fs.existsSync(runner.controlPath("extra-model-call")),
    false,
    `cancelled compaction must not call the model: ${runner.stderr()}`,
  );
  assert.doesNotMatch(
    fs.readFileSync(runner.launch.sessionFile, "utf8"),
    /"type":"compaction"/u,
    "cancelled compaction must not append a compaction entry",
  );
  assert.deepEqual(
    runner.shutdownErrors(),
    [],
    `stop shutdown recorded errors: ${runner.stderr()}`,
  );
});
