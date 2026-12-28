import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { publishAttachment } from "../../src/agent/attachment.ts";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { prepareHeadlessLaunch } from "../../src/agent/launch.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { writeGlobalOverseerEnabled } from "../../src/agent/overseer.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerDelegate, releaseOwnerAttachment } from "../../src/agent/run-controls.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { AgyInboundQueue, applyHookTransition } from "../../src/pi-intercom/agy/inbound-queue.ts";
import { inspectConversationLineage } from "../../src/pi-intercom/agy/delivery.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { agyPeerId, parseWakeCredentials } from "../../src/pi-intercom/agy/paths.ts";
import {
  parseObserveCliArgs,
  readPaneConversationId,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { formatExternalAgentNotice } from "../../src/pi-intercom/harness/delivery.ts";
import {
  harnessSubagentsStatusPath,
  listHarnessSubagentsStatuses,
  readHarnessSubagentsStatus,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { readJson, record, strings, text } from "../support/assertions.ts";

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
  "inspectConversationLineage only classifies a present subagentSpec as a subagent",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "agy-lineage-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const executable = path.join(dir, "fake-agentapi.mjs");
    const inspect = async (metadata: Record<string, unknown>) => {
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          `console.log(${JSON.stringify(JSON.stringify({ response: { conversationMetadata: { metadata } } }))});`,
        ].join("\n"),
        { mode: 0o755 },
      );
      return await inspectConversationLineage(
        { lsAddress: "localhost:54321", csrfToken: "token", agentApiExe: executable },
        "conv-lineage-1234",
      );
    };
    for (const [metadata, isSubagent] of [
      [{ parentConversationId: "", nestingDepth: 0 }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: null }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: false }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: "" }, false],
      [{ parentConversationId: "", nestingDepth: 0, subagentSpec: { role: "worker" } }, true],
      [{ parentConversationId: "conv-parent-1234", nestingDepth: 0 }, true],
      [{ parentConversationId: "", nestingDepth: 2 }, true],
    ] as const) {
      const lineage = await inspect(metadata);
      assert.equal(lineage?.isSubagent, isSubagent, JSON.stringify(metadata));
    }
  },
);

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
    assert.equal(queue.hasPending, true);
    preInv.batch?.commit();
    assert.equal(queue.hasPending, false);

    const postQueue = new AgyInboundQueue();
    postQueue.enqueue("post-1", "Post invocation batch");
    const postInv = applyHookTransition({ hookEventName: "PostInvocation" }, postQueue);
    assert.equal(postInv.status, "working");
    assert.deepEqual(postInv.response, {
      injectSteps: [{ systemMessage: { systemMessage: "Post invocation batch" } }],
      terminationBehavior: "force_continue",
    });
    assert.ok(postInv.batch);
    postInv.batch.commit();
    assert.deepEqual(applyHookTransition({ hookEventName: "PostInvocation" }, postQueue), {
      status: "working",
      response: {},
    });

    queue.enqueue("msg-2", "Queued before stop");
    const stopContinue = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      queue,
    );
    assert.equal(stopContinue.status, "working");
    assert.deepEqual(stopContinue.response, { decision: "continue", reason: "Queued before stop" });

    stopContinue.batch?.commit();
    queue.enqueue("msg-3", "Canceled turn should not continue");
    const stopCanceled = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "USER_CANCELED" },
      queue,
    );
    assert.equal(stopCanceled.status, "idle");
    assert.deepEqual(stopCanceled.response, {});
    assert.equal(queue.length, 1);
    const stopNotFullyIdle = applyHookTransition(
      { hookEventName: "Stop", terminationReason: "USER_CANCELED", fullyIdle: false },
      queue,
    );
    assert.deepEqual(stopNotFullyIdle, { status: "working", response: {} });
    assert.equal(queue.length, 1);
  },
);

nodeTest("agy Stop delivers a heads-up on its own and commits it only once", () => {
  const queue = new AgyInboundQueue();
  const committed: string[] = [];
  queue.enqueue("note", "Overseer heads-up", { onDrain: () => committed.push("note") });
  const stop = { hookEventName: "Stop" };
  const delivery = applyHookTransition(stop, queue);
  assert.deepEqual(delivery.response, {
    decision: "continue",
    reason: "Overseer heads-up",
  });
  assert.deepEqual(committed, []);
  assert.ok(delivery.batch);
  delivery.batch.commit();
  assert.deepEqual(applyHookTransition(stop, queue), { status: "idle", response: {} });
  assert.deepEqual(committed, ["note"]);
});

nodeTest("AgyInboundQueue invokes onDrain on commit and onEvict on overflow or clear", () => {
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

  const batch = queue.take();
  assert.ok(batch !== undefined);
  assert.match(batch.text, /Body 1/);
  assert.match(batch.text, /Body 64/);
  batch.commit();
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

nodeTest("formatExternalAgentNotice formats completions, checkpoints, and heads-up notes", () => {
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
  const formattedCompletion = formatExternalAgentNotice(completion);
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
  const formattedEscalation = formatExternalAgentNotice(escalation);
  assert.equal(formattedEscalation.title, "Overseer checkpoint (run-8765)");
  assert.match(formattedEscalation.text, /Overseer checkpoint paused child run/);
  assert.match(formattedEscalation.text, /run-87654321-bbbb/);

  const note: Completion = {
    id: "note:run-87654321-bbbb:1",
    owner: "agy-conv-1",
    message: {
      customType: "overseer-note",
      content: "Child adjusted test helper scope.",
      display: true,
      details: { id: "run-87654321-bbbb" },
    },
  };
  const formattedNote = formatExternalAgentNotice(note);
  assert.equal(formattedNote.title, "Overseer heads-up (run-8765)");
  assert.match(formattedNote.text, /Overseer non-blocking heads-up/);
});

nodeTest(
  "ExternalAgentOwner rejects context:fork and unconfigured headless models cleanly and lists empty inventory",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env.HOME), "agy-owner-unit-"));
    const owner = new ExternalAgentOwner({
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

function headlessProfile(t: TestContext) {
  const cwd = mkdtempSync(path.join(text(process.env.HOME), "agy-overseer-"));
  const agentDir = path.join(cwd, "agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, agentDir };
}

nodeTest(
  "prepareHeadlessLaunch reads global on and off ahead of opposite Pi settings",
  async (t) => {
    const { cwd, agentDir } = headlessProfile(t);
    const extension = path.join(cwd, "provider.mjs");
    const host = fileURLToPath(new URL("../support/native-host.ts", import.meta.url));
    writeFileSync(
      extension,
      [
        `import { loadNativeAI } from ${JSON.stringify(host)};`,
        "export default async function fixture(pi) {",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  pi.registerProvider(fauxProvider({ provider: "fixture", models: [{ id: "worker" }] }).provider);',
        "}",
      ].join("\n"),
    );
    for (const enabled of [true, false]) {
      write(path.join(agentDir, "settings.json"), {
        extensions: [extension],
        subagents: { overseer: { enabled: !enabled, reviewer: "off" } },
      });
      writeGlobalOverseerEnabled(agentDir, enabled);
      const launch = await prepareHeadlessLaunch({
        agentDir,
        base: cwd,
        executionCwd: cwd,
        owner: agyPeerId("conv-overseer"),
        input: { prompt: "Review", model: "fixture/worker" },
      });
      assert.deepEqual(launch.overseer, enabled ? { enabled: true, judge: "off" } : undefined);
    }
  },
);

for (const [kind, name] of [
  ["owner", "external owners keep the absent, on or off global snapshot through preflight"],
  ["peer", "an external peer snapshots Overseer before its first delegate creates the owner"],
] as const) {
  nodeTest(name, async (t) => {
    const { cwd, agentDir } = headlessProfile(t);
    // Two distinct offline selection failures expose which model the actual owner
    // delegated to, without launching a worker or contacting a provider.
    const overseer = /Model fixture\/overseer is unavailable; no fallback was used\./u;
    const unconfigured = /No selected model; no fallback was used\./u;
    for (const [settings, initial, later, expected] of [
      [false, undefined, true, unconfigured],
      [true, undefined, false, overseer],
      [false, true, false, overseer],
      [true, false, true, unconfigured],
    ] as const) {
      write(path.join(agentDir, "settings.json"), {
        subagents: { overseer: { enabled: settings, model: "fixture/overseer" } },
      });
      writeGlobalOverseerEnabled(agentDir, initial);
      const id = `conv-snapshot-${String(settings)}-${String(initial)}`;
      const target =
        kind === "peer"
          ? new AgyPeer(
              id,
              loadConfig(() => undefined),
              { cwd },
            )
          : new ExternalAgentOwner({
              owner: agyPeerId(id),
              cwd: () => cwd,
              deliverNotice: async () => assert.fail("unexpected delivery"),
            });
      const base = ownerDirectory(agentDir, agyPeerId(id));
      try {
        assert.equal(existsSync(base), false);
        writeGlobalOverseerEnabled(agentDir, later);
        const input = { prompt: "Review" };
        const result =
          target instanceof AgyPeer
            ? await target.executeDelegate(input, undefined)
            : await target.delegate(input, undefined);
        assert.equal(existsSync(base), true);
        assert.equal(result.isError, true);
        assert.match(text(result.content[0]?.text), expected);
      } finally {
        await target.close();
      }
    }
  });
}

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
    writeFileSync(path.join(workspace, "provider-name"), "healthy-ext");
    writeFileSync(
      extFile,
      [
        'import { readFileSync } from "node:fs";',
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function mixedProviders(pi) {",
        "  globalThis.__AGY_LEAKED = true;",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  const healthy = fauxProvider({ provider: readFileSync("./provider-name", "utf8"), models: [{ id: "good-model", reasoning: true }] });',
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

    const implicitDiagnostics: string[] = [];
    const implicit = await prepareHeadlessLaunch({
      input: { prompt: "Implicit model check" },
      base,
      owner: agyPeerId("conv-mixed-providers"),
      agentDir,
      executionCwd: workspace,
      onDiagnostic: (message) => implicitDiagnostics.push(message),
    });
    assert.equal(implicit.provider, "healthy-ext");
    assert.equal(implicit.model, "good-model");
    assert.equal(Reflect.get(globalThis, "__AGY_LEAKED"), undefined);
    assert.ok(
      implicitDiagnostics.some(
        (message) =>
          message.includes('Provider "broken-ext"') && message.includes("secret command failed"),
      ),
      `expected broken-ext diagnostic, got ${JSON.stringify(implicitDiagnostics)}`,
    );

    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [extFile],
        defaultProjectTrust: "always",
      }),
    );
    const fallbackDiagnostics: string[] = [];
    const fallback = await prepareHeadlessLaunch({
      input: { prompt: "Available fallback check" },
      base,
      owner: agyPeerId("conv-mixed-providers"),
      agentDir,
      executionCwd: workspace,
      onDiagnostic: (message) => fallbackDiagnostics.push(message),
    });
    assert.equal(fallback.provider, "healthy-ext");
    assert.equal(fallback.model, "good-model");
    assert.ok(
      fallbackDiagnostics.some(
        (message) =>
          message.includes('Provider "broken-ext"') && message.includes("secret command failed"),
      ),
      `expected fallback diagnostic, got ${JSON.stringify(fallbackDiagnostics)}`,
    );

    const brokenOnlyExt = path.join(root, "broken-only.mjs");
    writeFileSync(
      brokenOnlyExt,
      [
        `import { loadNativeAI } from ${JSON.stringify(loadNativeAiPath)};`,
        "export default async function brokenOnly(pi) {",
        `  const { fauxProvider } = await loadNativeAI(${JSON.stringify(packageRoot())});`,
        '  const template = fauxProvider({ provider: "broken-only", models: [{ id: "good-model", reasoning: true }] });',
        "  pi.registerProvider({",
        "    ...template.provider,",
        "    auth: {",
        "      apiKey: {",
        "        resolve() {",
        '          throw new Error("vault locked");',
        "        },",
        "      },",
        "    },",
        "  });",
        "}",
      ].join("\n"),
    );
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [brokenOnlyExt],
        defaultProjectTrust: "always",
      }),
    );
    await assert.rejects(
      () =>
        prepareHeadlessLaunch({
          input: { prompt: "Broken only check" },
          base,
          owner: agyPeerId("conv-broken-only"),
          agentDir,
          executionCwd: workspace,
        }),
      /No selected model; no fallback was used\..*Provider "broken-only".*vault locked/,
    );
  },
);

function buildTestLaunch(options: {
  readonly id: string;
  readonly owner: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly createdAt: number;
}): Launch {
  const sessionFile = path.join(options.cwd, `${options.id}.jsonl`);
  writeFileSync(sessionFile, "");
  return {
    version: 1,
    id: options.id,
    rootId: options.id,
    owner: options.owner,
    cwd: options.cwd,
    agentDir: options.agentDir,
    sdk: options.cwd,
    entry: path.join(options.cwd, "entry.js"),
    sessionFile,
    sessionId: `sess-${options.id}`,
    prompt: `Task ${options.id}`,
    context: "fresh",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    thinking: "low",
    trusted: true,
    createdAt: options.createdAt,
  };
}

function seedStoredRun(
  base: string,
  launch: Launch,
  endedAt?: number,
): { readonly runDir: string; readonly resultFile: string } {
  const runDir = path.join(base, launch.id);
  mkdirSync(runDir, { recursive: true });
  write(path.join(runDir, "launch.json"), launch);
  const resultFile = path.join(runDir, "result.json");
  if (endedAt !== undefined) {
    const result: Result = {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt,
    };
    write(resultFile, result);
  }
  return { runDir, resultFile };
}

nodeTest(
  "ExternalAgentOwner prunes agy-receipts.json entries when completion files are gone while retaining live ones",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env.HOME), "agy-prune-cwd-"));
    const agentDir = text(
      process.env.PI_CODING_AGENT_DIR ?? path.join(text(process.env.HOME), ".pi", "agent"),
    );
    const ownerId = agyPeerId("conv-unit-prune");
    const delivered: string[] = [];
    const makeOwner = () =>
      new ExternalAgentOwner({
        owner: ownerId,
        cwd: () => cwd,
        deliverNotice: (notice, callbacks) => {
          delivered.push(notice.id);
          callbacks.commit();
          return Promise.resolve();
        },
      });

    const owner = makeOwner();
    t.after(async () => {
      await owner.close();
      rmSync(owner.base, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    });

    const keepLaunch = buildTestLaunch({
      id: "run-keep",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1000,
    });
    const dropFileLaunch = buildTestLaunch({
      id: "run-drop-file",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1001,
    });
    const dropDirLaunch = buildTestLaunch({
      id: "run-drop-dir",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1002,
    });
    const settlingLaunch = buildTestLaunch({
      id: "run-settling",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1003,
    });

    const keepStored = seedStoredRun(owner.base, keepLaunch, 2000);
    const dropFileStored = seedStoredRun(owner.base, dropFileLaunch, 2001);
    const dropDirStored = seedStoredRun(owner.base, dropDirLaunch, 2002);
    const settlingStored = seedStoredRun(owner.base, settlingLaunch);
    write(path.join(settlingStored.runDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-settling-1",
          runId: settlingLaunch.id,
          owner: ownerId,
          at: 1500,
          model: "judge-model",
          findings: [
            {
              kind: "bug",
              file: "src/index.ts",
              excerpt: "const x = 1;",
              why: "Check variable scope.",
              blocking: false,
            },
          ],
        },
      ],
    });

    await owner.runs({ action: "list" });
    owner.scan();

    const receiptsFile = path.join(owner.base, "agy-receipts.json");
    assert.deepEqual(delivered, [
      "note:note-settling-1",
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
    ]);
    const initialReceipts = record(readJson(receiptsFile));
    assert.deepEqual(strings(initialReceipts.completions), [
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
    ]);
    assert.deepEqual(strings(initialReceipts.notes), ["note-settling-1"]);

    // Re-scanning while completion files remain keeps them deduplicated and retained.
    owner.scan();
    assert.equal(delivered.length, 4);
    assert.deepEqual(strings(record(readJson(receiptsFile)).completions), [
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
    ]);

    // Removing completion files (or entire run dirs) and finishing the unfinished run prunes stale IDs.
    rmSync(dropFileStored.resultFile);
    rmSync(dropDirStored.runDir, { recursive: true, force: true });
    write(settlingStored.resultFile, {
      id: settlingLaunch.id,
      owner: ownerId,
      status: "completed",
      endedAt: 2003,
    });
    owner.scan();

    assert.deepEqual(delivered, [
      "note:note-settling-1",
      "run-keep",
      "run-drop-file",
      "run-drop-dir",
      "run-settling",
    ]);
    const prunedReceipts = record(readJson(receiptsFile));
    assert.deepEqual(strings(prunedReceipts.completions), ["run-keep", "run-settling"]);
    // Settlement no longer retires an Overseer note: its independent receipt
    // must prevent redelivery until the note itself leaves the inventory.
    assert.deepEqual(strings(prunedReceipts.notes), ["note-settling-1"]);
    owner.scan();
    assert.equal(delivered.filter((id) => id === "note:note-settling-1").length, 1);
    rmSync(path.join(settlingStored.runDir, "overseer-notes.json"));
    owner.scan();
    assert.deepEqual(strings(record(readJson(receiptsFile)).notes), []);

    writeFileSync(dropFileStored.resultFile, "{");
    owner.scan();
    assert.equal(owner.hasActiveWork(), true, "in-flight notices still prevent retirement");
    await setImmediate();
    assert.equal(owner.hasActiveWork(), false, "a repair watch alone must not pin an idle peer");
    rmSync(dropFileStored.resultFile);
    owner.scan();
    assert.equal(owner.hasActiveWork(), true, "an unfinished run still prevents retirement");

    // A receipt-file write failure or disabled-overseer malformed escalation never blocks notice delivery.
    const nonOverseerLaunch = buildTestLaunch({
      id: "run-non-overseer-unfinished",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 3000,
    });
    const nonOverseerStored = seedStoredRun(owner.base, nonOverseerLaunch);
    writeFileSync(path.join(nonOverseerStored.runDir, "escalation.json"), "{invalid-json\n");

    const lateLaunch = buildTestLaunch({
      id: "run-late-complete",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 3001,
    });
    const lateStored = seedStoredRun(owner.base, lateLaunch, 3002);
    rmSync(keepStored.resultFile);
    if (process.getuid?.() !== 0) {
      chmodSync(owner.base, 0o500);
      try {
        owner.scan();
        assert.equal(delivered.includes("run-late-complete"), true);
      } finally {
        chmodSync(owner.base, 0o700);
      }
      owner.scan();
      assert.deepEqual(strings(record(readJson(receiptsFile)).completions), [
        "run-settling",
        "run-late-complete",
      ]);
    }
    rmSync(nonOverseerStored.runDir, { recursive: true, force: true });
    rmSync(lateStored.runDir, { recursive: true, force: true });

    // Reconnecting after all remaining completion files are gone prunes the ledger to empty.
    await owner.close();
    assert.equal(record(readJson(path.join(owner.base, "attachment.json"))).attached, false);
    rmSync(keepStored.runDir, { recursive: true, force: true });
    rmSync(settlingStored.runDir, { recursive: true, force: true });
    rmSync(dropFileStored.runDir, { recursive: true, force: true });

    const owner2 = makeOwner();
    t.after(() => owner2.close());
    await owner2.runs({ action: "list" });
    owner2.scan();
    const emptyReceipts = record(readJson(receiptsFile));
    assert.deepEqual(strings(emptyReceipts.completions), []);
    assert.deepEqual(strings(emptyReceipts.escalations), []);
    assert.deepEqual(strings(emptyReceipts.notes), []);
  },
);

nodeTest(
  "shared owner controls refuse cancelled launches before enqueue and scope attachment release to the generation",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "owner-controls-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const base = path.join(dir, "owner-base");
    mkdirSync(base, { recursive: true });

    const preAborted = new AbortController();
    preAborted.abort();

    let prepareCalled = false;
    await assert.rejects(
      () =>
        executeOwnerDelegate({
          base,
          shutdown: new AbortController().signal,
          signal: preAborted.signal,
          prepareLaunch: () => {
            prepareCalled = true;
            return Promise.reject(new Error("unreachable"));
          },
          assertAttached: () => undefined,
        }),
      /Delegation cancelled before launch\./,
    );
    assert.equal(prepareCalled, false);

    const postAbort = new AbortController();
    const launch = buildTestLaunch({
      id: "run-post-abort",
      owner: "owner-1",
      cwd: dir,
      agentDir: dir,
      createdAt: 1000,
    });
    seedStoredRun(base, launch);
    await assert.rejects(
      () =>
        executeOwnerDelegate({
          base,
          shutdown: new AbortController().signal,
          signal: postAbort.signal,
          prepareLaunch: () => {
            postAbort.abort();
            return Promise.resolve(launch);
          },
          assertAttached: () => undefined,
        }),
      /Delegation cancelled after preparation; no run was started\./,
    );
    assert.equal(existsSync(path.join(base, launch.id, "commands", `${launch.id}.json`)), false);

    publishAttachment(base, ownIdentity(), "gen-active", false);
    const attachmentFile = path.join(base, "attachment.json");
    await releaseOwnerAttachment({
      base,
      owner: "owner-1",
      matches: (attachment) => attachment.generation === "gen-other",
      report: () => undefined,
    });
    assert.equal(record(readJson(attachmentFile)).attached, true);

    await releaseOwnerAttachment({
      base,
      owner: "owner-1",
      matches: (attachment) => attachment.generation === "gen-active",
      report: () => undefined,
    });
    const released = record(readJson(attachmentFile));
    assert.equal(released.attached, false);
    assert.equal(released.generation, "gen-active");
  },
);

nodeTest(
  "ExternalAgentOwner publishes active subagent metadata with provider/model/thinking and preserves successor status inodes on close",
  async (t) => {
    const cwd = mkdtempSync(path.join(text(process.env.HOME), "agy-status-cwd-"));
    const agentDir = text(
      process.env.PI_CODING_AGENT_DIR ?? path.join(text(process.env.HOME), ".pi", "agent"),
    );
    const convId = "conv-status-unit-1234";
    const ownerId = agyPeerId(convId);
    const owner = new ExternalAgentOwner({
      owner: ownerId,
      cwd: () => cwd,
      deliverNotice: (_notice, callbacks) => {
        callbacks.commit();
        return Promise.resolve();
      },
    });
    const statusPath = harnessSubagentsStatusPath("agy", convId);
    const children = [0, 1].map(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
        detached: true,
        stdio: "ignore",
      }),
    );
    t.after(async () => {
      await owner.close();
      for (const { pid } of children) {
        if (pid === undefined || pid <= 0) {
          continue;
        }
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
      rmSync(owner.base, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
      rmSync(statusPath, { force: true });
    });
    await Promise.all(children.map((child) => once(child, "spawn")));
    const [activeChild, supersededChild] = children;
    assert.ok(activeChild?.pid !== undefined && supersededChild?.pid !== undefined);

    const activeLaunch: Launch = {
      ...buildTestLaunch({
        id: "run-active-1",
        owner: ownerId,
        cwd,
        agentDir,
        createdAt: 2000,
      }),
      name: "auth-audit",
      provider: "openai-codex",
      model: "gpt-6.2-sol",
      thinking: "high",
      readOnly: true,
    };
    const supersededLaunch = buildTestLaunch({
      id: "run-superseded-1",
      owner: ownerId,
      cwd,
      agentDir,
      createdAt: 1500,
    });
    const activeStored = seedStoredRun(owner.base, activeLaunch);
    const supersededStored = seedStoredRun(owner.base, supersededLaunch);
    // Point actor locks at dedicated detached children so owner.close() never signals the test runner.
    write(path.join(activeStored.runDir, "actor.lock", "process.json"), {
      ...ownIdentity(activeChild.pid),
      token: "tok-active-1",
    });
    write(path.join(activeStored.runDir, "waiting.json"), {
      since: 2010,
      work: [{ id: "bg-1", description: "watch CI checks" }],
    });
    write(path.join(supersededStored.runDir, "actor.lock", "process.json"), {
      ...ownIdentity(supersededChild.pid),
      token: "tok-superseded-1",
    });
    write(path.join(supersededStored.runDir, "successor.json"), { id: "run-active-1" });

    await owner.runs({ action: "list" });
    owner.scan();

    let published = readHarnessSubagentsStatus("agy", convId);
    for (let attempt = 0; attempt < 50 && published === undefined; attempt += 1) {
      await delay(20);
      published = readHarnessSubagentsStatus("agy", convId);
    }
    assert.ok(published !== undefined, "expected subagents status file to be published");
    assert.equal(published.activeCount, 1);
    assert.equal(published.conversationId, convId);
    assert.equal(published.owner, ownerId);
    assert.equal(published.mcpPid, process.pid);
    assert.equal(published.active.length, 1);
    const [row] = published.active;
    assert.ok(row !== undefined);
    assert.equal(row.id, "run-active-1");
    assert.equal(row.name, "auth-audit");
    assert.equal(row.provider, "openai-codex");
    assert.equal(row.model, "gpt-6.2-sol");
    assert.equal(row.thinking, "high");
    assert.equal(row.readOnly, true);
    assert.equal(row.pid, activeChild.pid);
    assert.equal(row.waiting, "watch CI checks");

    // A successor MCP server replacing the status file inode must survive the old owner's close().
    writeHarnessSubagentsStatus("agy", convId, {
      ...published,
      mcpPid: process.pid + 1,
      updatedAt: published.updatedAt + 1000,
    });
    await owner.close();
    const retained = readHarnessSubagentsStatus("agy", convId);
    assert.ok(retained !== undefined, "successor status inode must not be deleted on close");
    assert.equal(retained.mcpPid, process.pid + 1);
  },
);

nodeTest(
  "observe-cli parses arguments and resolves target conversation from flag or tmux pane",
  (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env.HOME), "agy-obs-cli-"));
    const convPane = "conv-pane-11112222";
    const convFlag = "conv-flag-33334444";
    t.after(() => {
      rmSync(fakeHome, { recursive: true, force: true });
    });

    assert.deepEqual(parseObserveCliArgs(["--pane", "%42", "--wait-on-empty", "run-abc12345"]), {
      paneId: "%42",
      runId: "run-abc12345",
      waitOnEmpty: true,
      help: false,
    });
    assert.deepEqual(parseObserveCliArgs(["-c", convPane]), {
      conversationId: convPane,
      waitOnEmpty: false,
      help: false,
    });
    assert.throws(() => parseObserveCliArgs(["--unknown"]), /Unknown option/);
    assert.throws(() => parseObserveCliArgs(["--pane"]), /Missing value/);

    const paneDir = path.join(fakeHome, ".cache", "pocketmux", "agy");
    mkdirSync(paneDir, { recursive: true });
    writeFileSync(
      path.join(paneDir, "pane_42.json"),
      JSON.stringify({ conversation_id: convPane, agent_state: "working" }),
    );
    assert.equal(readPaneConversationId("%42", fakeHome), convPane);
    assert.equal(readPaneConversationId("invalid", fakeHome), undefined);

    assert.deepEqual(
      resolveAgyObserverTarget({ conversationId: convFlag, paneId: "%42" }, { home: fakeHome }),
      { conversationId: convFlag, source: "flag" },
    );
    assert.deepEqual(resolveAgyObserverTarget({ paneId: "%42" }, { home: fakeHome, env: {} }), {
      conversationId: convPane,
      source: "pane",
    });
    assert.throws(
      () => resolveAgyObserverTarget({ paneId: "%99" }, { home: fakeHome, env: {} }),
      /pane %99/,
    );
    assert.equal(
      resolveAgyObserverTarget({}, { home: fakeHome, env: { TMUX_PANE: "%99" } }),
      undefined,
    );
  },
);

nodeTest(
  "observe-cli active-status fallback requires verified live actor identity and rejects reused or unverified PIDs",
  { skip: process.platform === "android" && "Android replacement needs a native clock bound" },
  async (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env.HOME), "agy-obs-fallback-"));
    const agentDir = path.resolve(
      text(process.env.PI_CODING_AGENT_DIR ?? path.join(text(process.env.HOME), ".pi", "agent")),
    );
    const convNoActor = "conv-noactor-1111";
    const convUnverified = "conv-unverified-1555";
    const convReused = "conv-reused-2222";
    const convFinished = "conv-finished-3333";
    const convLive = "conv-live-4444";
    const convs = [convNoActor, convUnverified, convReused, convFinished, convLive];
    const children = [0, 1].map(() =>
      spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" }),
    );
    t.after(() => {
      for (const { pid } of children) {
        if (pid === undefined || pid <= 0) {
          continue;
        }
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
      rmSync(fakeHome, { recursive: true, force: true });
      for (const convId of convs) {
        rmSync(harnessSubagentsStatusPath("agy", convId), { force: true });
        rmSync(ownerDirectory(agentDir, agyPeerId(convId)), { recursive: true, force: true });
      }
    });
    await Promise.all(children.map((child) => once(child, "spawn")));
    const [reusedChild, liveChild] = children;
    assert.ok(reusedChild?.pid !== undefined && liveChild?.pid !== undefined);

    const reusedCurrent = ownIdentity(reusedChild.pid);
    const liveIdentity = ownIdentity(liveChild.pid);
    assert.notEqual(
      reusedCurrent.identity,
      "unverified",
      "detached sleeper leads its process group",
    );
    assert.notEqual(
      liveIdentity.identity,
      "unverified",
      "detached sleeper leads its process group",
    );
    const staleBirth =
      process.platform === "linux"
        ? reusedCurrent.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) + 1n))
        : reusedCurrent.identity.replace(/\d{4} (\d+)$/, "2000 $1");

    const seedSnapshot = (
      convId: string,
      runId: string,
      pid: number,
      updatedAt: number,
      endedAt?: number,
    ) => {
      const ownerId = agyPeerId(convId);
      const base = ownerDirectory(agentDir, ownerId);
      const launch = buildTestLaunch({
        id: runId,
        owner: ownerId,
        cwd: fakeHome,
        agentDir,
        createdAt: updatedAt - 500,
      });
      const stored = seedStoredRun(base, launch, endedAt);
      writeHarnessSubagentsStatus("agy", convId, {
        version: 1,
        conversationId: convId,
        owner: ownerId,
        mcpPid: process.pid,
        updatedAt,
        activeCount: 1,
        active: [
          {
            id: runId,
            provider: "openai-codex",
            model: "gpt-6.2-sol",
            thinking: "high",
            status: "running",
            pid,
            createdAt: updatedAt - 500,
          },
        ],
      });
      return stored;
    };

    // 1. Stale snapshot whose recorded PID belongs to a live unrelated process, with no actor lock.
    seedSnapshot(convNoActor, "run-no-actor", reusedChild.pid, 6000);

    // 2. Stale snapshot whose durable actor claim has identity "unverified" on a live PID.
    const unverifiedStored = seedSnapshot(convUnverified, "run-unverified", reusedChild.pid, 5500);
    write(path.join(unverifiedStored.runDir, "actor.lock", "process.json"), {
      pid: reusedChild.pid,
      identity: "unverified",
      token: "tok-unverified-stale",
    });

    // 3. Stale snapshot AND stale actor.lock whose PID was reassigned to another process.
    const reusedStored = seedSnapshot(convReused, "run-reused", reusedChild.pid, 5000);
    const reusedProcessFile = path.join(reusedStored.runDir, "actor.lock", "process.json");
    write(reusedProcessFile, {
      ...reusedCurrent,
      identity: staleBirth,
      token: "tok-reused-stale",
    });
    utimesSync(reusedProcessFile, new Date(0), new Date(0));

    // 4. Stale snapshot for a run that already wrote result.json even while a live actor exists.
    const finishedStored = seedSnapshot(convFinished, "run-finished", liveChild.pid, 4500, 4400);
    write(path.join(finishedStored.runDir, "actor.lock", "process.json"), {
      ...liveIdentity,
      token: "tok-finished",
    });

    // 5. Genuine live actor matching its durable birth identity.
    const liveStored = seedSnapshot(convLive, "run-live", liveChild.pid, 3000);
    write(path.join(liveStored.runDir, "actor.lock", "process.json"), {
      ...liveIdentity,
      token: "tok-live",
    });

    assert.equal(listHarnessSubagentsStatuses("agy").length >= 5, true);
    assert.deepEqual(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), {
      conversationId: convLive,
      source: "active-status",
    });

    const exited = once(liveChild, "exit");
    process.kill(-liveChild.pid, "SIGKILL");
    await exited;

    assert.equal(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), undefined);
  },
);
