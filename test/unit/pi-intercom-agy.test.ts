import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { packageRoot } from "../../src/agent/host.ts";
import { prepareHeadlessLaunch } from "../../src/agent/launch.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { AgyAgentOwner } from "../../src/pi-intercom/agy/agent-runs.ts";
import { formatAgyAgentNotice } from "../../src/pi-intercom/agy/delivery.ts";
import { AgyInboundQueue, applyHookTransition } from "../../src/pi-intercom/agy/inbound-queue.ts";
import { agyPeerId, parseWakeCredentials } from "../../src/pi-intercom/agy/paths.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { text } from "../support/assertions.ts";

function sampleSession(): SessionInfo {
  return {
    id: agyPeerId("conv-12345678"),
    name: "agy-demo",
    cwd: "/tmp/demo",
    model: "agy (Gemini 4 Neon (Low))",
    status: "idle",
  };
}

nodeTest(
  "readAgyLastMessage reads latest completed PLANNER_RESPONSE and full transcript fallback",
  (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "agy-transcript-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const transcriptPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");
    const fullBody = `Full untruncated response: ${"x".repeat(40)}`;

    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER",
          type: "USER_INPUT",
          status: "DONE",
          content: "hi",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "First answer",
        }),
        JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Truncated...",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          content: "",
          error: "upstream quota error",
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      fullPath,
      `${JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: fullBody,
      })}\n`,
    );

    const page1 = readAgyLastMessage(transcriptPath, sampleSession(), { offset: 0, limit: 20 });
    assert.ok(!("error" in page1));
    assert.equal(page1.entryId, "step-4");
    assert.equal(page1.text, fullBody.slice(0, 20));
    assert.equal(page1.totalLength, fullBody.length);
    assert.equal(page1.nextOffset, 20);
    assert.deepEqual(page1.latestTurnError, { entryId: "step-5", error: "upstream quota error" });

    const page2 = readAgyLastMessage(transcriptPath, sampleSession(), {
      entryId: "step-4",
      offset: 20,
      limit: 100,
    });
    assert.ok(!("error" in page2));
    assert.equal(page2.text, fullBody.slice(20));
    assert.equal(page2.nextOffset, undefined);

    const earlier = readAgyLastMessage(transcriptPath, sampleSession(), { entryId: "step-2" });
    assert.ok(!("error" in earlier));
    assert.equal(earlier.text, "First answer");

    const missing = readAgyLastMessage(transcriptPath, sampleSession(), { entryId: "step-999" });
    assert.ok("error" in missing);
  },
);

nodeTest("parseWakeCredentials validates loopback address and required CSRF token", () => {
  const valid = parseWakeCredentials(
    [
      "ANTIGRAVITY_LS_ADDRESS=localhost:61871",
      "ANTIGRAVITY_CSRF_TOKEN=tok-abc-123",
      "ANTIGRAVITY_AGENTAPI_EXE=/usr/local/bin/agy",
    ].join("\n"),
  );
  assert.deepEqual(valid, {
    lsAddress: "localhost:61871",
    csrfToken: "tok-abc-123",
    agentApiExe: "/usr/local/bin/agy",
  });

  assert.deepEqual(
    parseWakeCredentials("ANTIGRAVITY_LS_ADDRESS=127.0.0.1:4242\nANTIGRAVITY_CSRF_TOKEN=t"),
    { lsAddress: "127.0.0.1:4242", csrfToken: "t" },
  );
  assert.equal(
    parseWakeCredentials("ANTIGRAVITY_LS_ADDRESS=example.com:443\nANTIGRAVITY_CSRF_TOKEN=tok"),
    undefined,
  );
  assert.equal(parseWakeCredentials("ANTIGRAVITY_LS_ADDRESS=localhost:61871\n"), undefined);
});

nodeTest(
  "applyHookTransition drains queued inbound on PreInvocation/Stop and always allows PreToolUse",
  () => {
    const queue = new AgyInboundQueue();
    assert.equal(queue.remember("msg-1"), true);
    assert.equal(queue.remember("msg-1"), false);
    queue.enqueue("msg-1", "Hello from Pi");

    const preTool = applyHookTransition(
      { hookEventName: "PreToolUse", toolName: "invoke_subagent" },
      queue,
    );
    assert.equal(preTool.status, "tool: invoke_subagent");
    assert.deepEqual(preTool.response, { decision: "allow" });
    assert.equal(queue.length, 1);

    const preInv = applyHookTransition({ hookEventName: "PreInvocation" }, queue);
    assert.equal(preInv.status, "working");
    assert.deepEqual(preInv.response, {
      injectSteps: [{ systemMessage: { systemMessage: "Hello from Pi" } }],
    });
    assert.equal(queue.length, 0);

    queue.enqueue("msg-2", "Queued before stop");
    const stopContinue = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      queue,
    );
    assert.equal(stopContinue.status, "working");
    assert.deepEqual(stopContinue.response, { decision: "continue", reason: "Queued before stop" });

    queue.enqueue("msg-3", "Canceled turn should not continue");
    const stopCanceled = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "USER_CANCELED" },
      queue,
    );
    assert.equal(stopCanceled.status, "idle");
    assert.deepEqual(stopCanceled.response, {});
    assert.equal(queue.length, 1);
  },
);

nodeTest("AgyInboundQueue invokes onDrain on drain and onEvict on overflow or clear", () => {
  const queue = new AgyInboundQueue();
  const drained: string[] = [];
  const evicted: string[] = [];

  for (let index = 0; index < 65; index += 1) {
    const id = `notice-${index}`;
    assert.equal(queue.remember(id), true);
    queue.enqueue(id, `Body ${index}`, {
      onDrain: () => drained.push(id),
      onEvict: () => evicted.push(id),
    });
  }
  assert.deepEqual(evicted, ["notice-0"]);
  assert.equal(drained.length, 0);
  // Evicted notice-0 is forgotten so the scanner can re-enqueue it, while active notice-1 remains remembered.
  assert.equal(queue.remember("notice-1"), false);
  assert.equal(queue.remember("notice-0"), true);
  queue.forget("notice-0");

  const batch = queue.drain();
  assert.ok(batch !== undefined);
  assert.match(batch, /Body 1/);
  assert.match(batch, /Body 64/);
  assert.equal(drained.length, 64);
  assert.equal(drained[0], "notice-1");
  assert.equal(drained[63], "notice-64");
  assert.deepEqual(evicted, ["notice-0"]);
  // Drained items stay remembered against duplicate delivery.
  assert.equal(queue.remember("notice-1"), false);

  assert.equal(queue.remember("notice-clear"), true);
  queue.enqueue("notice-clear", "Pending at shutdown", {
    onDrain: () => drained.push("notice-clear"),
    onEvict: () => evicted.push("notice-clear"),
  });
  queue.clear();
  assert.equal(queue.length, 0);
  assert.deepEqual(evicted, ["notice-0", "notice-clear"]);
  assert.equal(queue.remember("notice-clear"), true);
});

nodeTest("formatAgyAgentNotice formats completions, checkpoints, and heads-up notes", () => {
  const completion: Completion = {
    id: "run-12345678-aaaa",
    owner: "agy-conv-1",
    message: {
      customType: "agent-completion",
      content: "Child finished auditing auth routes.",
      display: true,
      details: { id: "run-12345678-aaaa", result: { status: "completed" } },
    },
  };
  const formattedCompletion = formatAgyAgentNotice(completion);
  assert.equal(formattedCompletion.title, "Child run completed (run-1234)");
  assert.match(formattedCompletion.text, /Child run completed.*run-12345678-aaaa/);
  assert.match(formattedCompletion.text, /agent_runs/);
  assert.match(formattedCompletion.text, /Child finished auditing auth routes\./);

  const escalation: Completion = {
    id: "escalation:run-87654321-bbbb:turn-2",
    owner: "agy-conv-1",
    message: {
      customType: "agent-escalation",
      content: "Paused before deleting fixture directory.",
      display: true,
      details: { id: "run-87654321-bbbb" },
    },
  };
  const formattedEscalation = formatAgyAgentNotice(escalation);
  assert.equal(formattedEscalation.title, "Overseer checkpoint (run-8765)");
  assert.match(formattedEscalation.text, /Overseer checkpoint paused child run/);
  assert.match(formattedEscalation.text, /run-87654321-bbbb/);

  const note: Completion = {
    id: "note:run-87654321-bbbb:1",
    owner: "agy-conv-1",
    wake: false,
    message: {
      customType: "overseer-note",
      content: "Child adjusted test helper scope.",
      display: true,
      details: { id: "run-87654321-bbbb" },
    },
  };
  const formattedNote = formatAgyAgentNotice(note);
  assert.equal(formattedNote.title, "Overseer heads-up (run-8765)");
  assert.match(formattedNote.text, /Overseer non-blocking heads-up/);
});

nodeTest(
  "AgyAgentOwner rejects context:fork and unconfigured headless models cleanly and lists empty inventory",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env.HOME), "agy-owner-unit-"));
    const owner = new AgyAgentOwner({
      owner: agyPeerId("conv-unit-owner"),
      cwd: () => cwd,
      deliverNotice: () => Promise.resolve(),
    });
    t.after(async () => {
      await owner.close();
      rmSync(cwd, { recursive: true, force: true });
    });

    const emptyList = await owner.runs({ action: "list" });
    assert.notEqual(emptyList.isError, true);
    assert.equal(existsSync(owner.base), false);

    const forkResult = await owner.delegate(
      { prompt: "Audit token scope", context: "fork" },
      undefined,
    );
    assert.equal(forkResult.isError, true);
    assert.match(text(forkResult.content[0]?.text), /native Pi session journal to fork/);
    assert.match(text(forkResult.content[0]?.text), /context: "fresh"/);
    assert.equal(existsSync(owner.base), false);

    const noModelResult = await owner.delegate({ prompt: "Audit token scope" }, undefined);
    assert.equal(noModelResult.isError, true);
    assert.match(text(noModelResult.content[0]?.text), /No selected model; no fallback was used\./);
  },
);

nodeTest(
  "prepareHeadlessLaunch settles healthy extension providers without failing on an unrelated broken provider",
  async (t) => {
    const root = mkdtempSync(path.join(text(process.env.HOME), "agy-broken-provider-"));
    const agentDir = path.join(root, "agent");
    const workspace = path.join(root, "ws");
    const base = path.join(root, "runs");
    const extFile = path.join(root, "mixed-providers.mjs");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(base, { recursive: true });
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const loadNativeAiPath = fileURLToPath(new URL("../support/native-host.ts", import.meta.url));
    writeFileSync(
      extFile,
      [
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function mixedProviders(pi) {",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  const healthy = fauxProvider({ provider: "healthy-ext", models: [{ id: "good-model", reasoning: true }] });',
        "  pi.registerProvider(healthy.provider);",
        "  const broken = {",
        "    ...healthy.provider,",
        '    id: "broken-ext",',
        '    getModels: () => healthy.provider.getModels().map((m) => ({ ...m, provider: "broken-ext" })),',
        "    auth: {",
        "      apiKey: {",
        "        resolve() {",
        '          throw new Error("secret command failed");',
        "        },",
        "      },",
        "    },",
        "  };",
        "  pi.registerProvider(broken);",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "healthy-ext",
        defaultModel: "good-model",
        defaultThinkingLevel: "medium",
        extensions: [extFile],
        defaultProjectTrust: "always",
      }),
    );

    const explicit = await prepareHeadlessLaunch({
      input: { prompt: "Explicit model check", model: "healthy-ext/good-model" },
      base,
      owner: agyPeerId("conv-mixed-providers"),
      agentDir,
      executionCwd: workspace,
    });
    assert.equal(explicit.provider, "healthy-ext");
    assert.equal(explicit.model, "good-model");

    const implicit = await prepareHeadlessLaunch({
      input: { prompt: "Implicit model check" },
      base,
      owner: agyPeerId("conv-mixed-providers"),
      agentDir,
      executionCwd: workspace,
    });
    assert.equal(implicit.provider, "healthy-ext");
    assert.equal(implicit.model, "good-model");
  },
);
