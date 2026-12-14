import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { createFauxCore, createProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { prepareLaunch, type LaunchContext } from "../../src/agent/launch.ts";
import { deliver, notifications, type Completion } from "../../src/agent/notifications.ts";
import { nativeModelThinking } from "../../src/agent/preflight.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { savedContinuation } from "../../src/agent/saved.ts";
import { isHexRunPrefix, resolveRunId, runDirectory, write } from "../../src/agent/storage.ts";
import { renderInspection } from "../../src/agent/view.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { recordAt } from "../../src/shared/unknown.ts";

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLaunch(base: string, owner: string, id: string, cwd: string): Launch {
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, `${id}.jsonl`);
  if (!fs.existsSync(sessionFile)) {
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: `sess-${id}`, timestamp: new Date().toISOString(), cwd })}\n`,
    );
  }
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    agentDir: path.dirname(base),
    sdk: process.cwd(),
    entry: path.join(process.cwd(), "src", "index.ts"),
    cwd,
    trusted: true,
    sessionFile,
    sessionId: `sess-${id}`,
    prompt: "do work",
    context: "fresh",
    provider: "test-provider",
    model: "test-model",
    thinking: "high",
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch, true);
  return launch;
}

function writeResult(base: string, launch: Launch, status: Result["status"], error?: string): void {
  const dir = runDirectory(base, launch.id);
  fs.writeFileSync(path.join(dir, "output.txt"), status === "completed" ? "done" : "failed");
  write(path.join(dir, "result.json"), {
    id: launch.id,
    owner: launch.owner,
    status,
    endedAt: Date.now(),
    ...(error !== undefined ? { error } : {}),
  });
}

async function createBoundSession(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly sessionManager: SessionManager;
    readonly factory?: ((pi: ExtensionAPI) => void) | undefined;
  },
) {
  const core = createFauxCore({
    api: "anthropic-messages",
    provider: "unit-faux",
    models: [{ id: "faux-model", reasoning: true }],
  });
  const [model] = core.models;
  let capturedApi: ExtensionAPI | undefined;
  let capturedCtx: ExtensionContext | undefined;
  const services = await createAgentSessionServices({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      extensionFactories: [
        (pi) => {
          capturedApi = pi;
          pi.registerProvider(
            createProvider({
              id: core.provider,
              auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
              models: core.models,
              api: { stream: core.stream, streamSimple: core.streamSimple },
            }),
          );
          pi.on("session_start", (_event, ctx) => {
            capturedCtx = ctx;
          });
          options.factory?.(pi);
        },
      ],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: options.sessionManager,
    model,
  });
  t.after(async () => {
    await session.abort();
    session.dispose();
  });
  await session.bindExtensions({ mode: "print" });
  assert.ok(capturedApi !== undefined);
  assert.ok(capturedCtx !== undefined);
  return { session, pi: capturedApi, ctx: capturedCtx };
}

nodeTest(
  "2A: native delegate() resolves per-model modelThinkingLevels for different models while keeping parent thinking on same model and honoring explicit overrides",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-2a-");
    const cwd = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const base = path.join(agentDir, "sessions", "agent-runs", "owner-2a");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        modelThinkingLevels: {
          "test-anth/claude-opus-5-5": "xhigh",
          "test-goog/gemini-4-carbon": "medium",
          "test-oai/gpt-6.3-astra": "xhigh",
        },
      }),
    );

    const [astra] = createFauxCore({
      api: "openai-responses",
      provider: "test-oai",
      models: [{ id: "gpt-6.3-astra", reasoning: true }],
    }).models;
    const [opus] = createFauxCore({
      api: "anthropic-messages",
      provider: "test-anth",
      models: [{ id: "claude-opus-5-5", reasoning: true }],
    }).models;
    const [carbon] = createFauxCore({
      api: "google-generative-ai",
      provider: "test-goog",
      models: [{ id: "gemini-4-carbon", reasoning: true }],
    }).models;
    const [unset] = createFauxCore({
      api: "openai-responses",
      provider: "test-oai",
      models: [{ id: "gpt-unset", reasoning: true }],
    }).models;
    const models = [astra, opus, carbon, unset];

    const sessionManager = SessionManager.inMemory(cwd);
    const context: LaunchContext = {
      cwd,
      isProjectTrusted: () => true,
      model: astra,
      modelRegistry: {
        find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
        getAll: () => models,
        getAvailable: () => models,
        isUsingOAuth: () => false,
      },
      sessionManager,
    };

    const launchFor = (input: { model?: string; thinking?: Launch["thinking"] }) =>
      prepareLaunch({
        input: { prompt: "check", ...input },
        context,
        base,
        owner: "owner-2a",
        agentDir,
        thinking: "high",
        executionCwd: cwd,
      });

    // Different model uses configured modelThinkingLevels.
    assert.equal((await launchFor({ model: "test-anth/claude-opus-5-5" })).thinking, "xhigh");
    assert.equal((await launchFor({ model: "test-goog/gemini-4-carbon" })).thinking, "medium");
    // Unset target model falls back to parent thinking level.
    assert.equal((await launchFor({ model: "test-oai/gpt-unset" })).thinking, "high");
    // Explicit thinking always overrides modelThinkingLevels.
    assert.equal(
      (await launchFor({ model: "test-anth/claude-opus-5-5", thinking: "low" })).thinking,
      "low",
    );
    // Same-model delegation (omitted or explicit) keeps parent's active thinking level ("high"),
    // even when settings.json configures "xhigh" for that model.
    assert.equal((await launchFor({})).thinking, "high");
    assert.equal((await launchFor({ model: "test-oai/gpt-6.3-astra" })).thinking, "high");

    // Direct helper check for nativeModelThinking used by cross-cwd preflight as well.
    const resolve = nativeModelThinking(
      { provider: "test-oai", id: "gpt-6.3-astra" },
      "high",
      (provider, id) =>
        provider === "test-anth" && id === "claude-opus-5-5" ? "xhigh" : undefined,
    );
    assert.equal(resolve(astra), "high");
    assert.equal(resolve(opus), "xhigh");
    assert.equal(resolve(unset), "high");
  },
);

nodeTest(
  "2B: session_compact clears workingOn on explicit/manual resets while preserving it on automatic threshold/overflow compactions",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-2b-");
    const sessionManager = SessionManager.inMemory(root);
    let lifecycle: IntercomLifecycle | undefined;
    const updates: Array<string | undefined> = [];

    const { session } = await createBoundSession(t, {
      cwd: root,
      agentDir: root,
      sessionManager,
      factory: (pi) => {
        const lc = new IntercomLifecycle(pi, {
          confirmSend: false,
          sendTimeoutMs: 1000,
          listTimeoutMs: 1000,
          otherDevices: [],
          brokerCommand: process.execPath,
          brokerArgs: [],
        });
        lifecycle = lc;
        const connection = {
          active: null,
          clearTimers: () => undefined,
          refreshGitContext: () => undefined,
          setWorkingOn: (value: string | undefined) => {
            lc.setWorkingOn(value);
            updates.push(value);
          },
          shutdown: async () => undefined,
          start: () => undefined,
          syncIdentity: () => undefined,
          syncStatus: () => undefined,
        };
        const journal = {
          clearNative: () => undefined,
          consume: () => undefined,
          reconcileConsumed: () => undefined,
          reset: () => undefined,
        };
        const delivery = {
          clearTimer: () => undefined,
          drain: async () => undefined,
          flush: () => undefined,
          redeliver: async () => undefined,
          reset: () => undefined,
          schedule: () => undefined,
          start: async () => undefined,
        };
        new IntercomSessionEvents(pi, { lifecycle: lc, connection, delivery, journal }).register();
      },
    });
    assert.ok(lifecycle !== undefined);

    const emitCompact = async (event: Partial<SessionCompactEvent>) => {
      await session.extensionRunner.emit({
        type: "session_compact",
        fromExtension: false,
        reason: "threshold",
        willRetry: false,
        compactionEntry: {
          type: "compaction",
          id: "c1",
          parentId: null,
          timestamp: new Date().toISOString(),
          summary: "summary",
          firstKeptEntryId: "e1",
          tokensBefore: 1000,
        },
        ...event,
      });
    };

    lifecycle.setWorkingOn("migrating auth");
    assert.equal(lifecycle.workingOn, "migrating auth");
    assert.ok(typeof lifecycle.workingOnUpdatedAt === "number" && lifecycle.workingOnUpdatedAt > 0);

    // Automatic threshold and overflow compactions preserve workingOn.
    await emitCompact({ reason: "threshold" });
    assert.equal(lifecycle.workingOn, "migrating auth");
    await emitCompact({ reason: "overflow", willRetry: true });
    assert.equal(lifecycle.workingOn, "migrating auth");
    assert.equal(updates.length, 0);

    // Manual compaction (/new-context or /compact) clears workingOn and workingOnUpdatedAt.
    await emitCompact({ reason: "manual" });
    assert.equal(lifecycle.workingOn, undefined);
    assert.equal(lifecycle.workingOnUpdatedAt, undefined);
    assert.deepEqual(updates, [undefined]);

    // Explicit posthorse reset details also clear workingOn.
    lifecycle.setWorkingOn("second task");
    await emitCompact({
      reason: "threshold",
      fromExtension: true,
      compactionEntry: {
        type: "compaction",
        id: "c2",
        parentId: null,
        timestamp: new Date().toISOString(),
        summary: "reset",
        firstKeptEntryId: "e2",
        tokensBefore: 1000,
        details: { posthorse: { kind: "explicit" } },
      },
    });
    assert.equal(lifecycle.workingOn, undefined);
    assert.equal(lifecycle.workingOnUpdatedAt, undefined);
    assert.deepEqual(updates, [undefined, undefined]);
  },
);

nodeTest(
  "2C: agent_runs resolves unique >=8-char hex prefixes, rejects ambiguous prefixes with full IDs, and keeps <8-char prefixes strict",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-2c-");
    const base = path.join(root, "owner-2c");
    fs.mkdirSync(base, { recursive: true });

    const idA = "a1b2c3d4-1111-4111-8111-111111111111";
    const idB = "a1b2c3d4-2222-4222-8222-222222222222";
    const idC = "deadbeef-3333-4333-8333-333333333333";
    makeLaunch(base, "owner-2c", idA, root);
    makeLaunch(base, "owner-2c", idB, root);
    makeLaunch(base, "owner-2c", idC, root);

    assert.equal(isHexRunPrefix("deadbeef"), true);
    assert.equal(isHexRunPrefix("deadbeef-3333"), true);
    assert.equal(isHexRunPrefix("DEADBEEF"), true);
    assert.equal(isHexRunPrefix("deadbee"), false);
    assert.equal(isHexRunPrefix("not-a-hex"), false);

    // Unique 8-char and uppercase/hyphenated prefixes resolve cleanly.
    assert.equal(resolveRunId(base, "deadbeef"), idC);
    assert.equal(resolveRunId(base, "DEADBEEF"), idC);
    assert.equal(resolveRunId(base, "a1b2c3d4-1111"), idA);

    // Ambiguous 8-char prefix fails fast listing both full IDs.
    assert.throws(
      () => resolveRunId(base, "a1b2c3d4"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Ambiguous run ID prefix "a1b2c3d4"/);
        assert.ok(error.message.includes(idA));
        assert.ok(error.message.includes(idB));
        return true;
      },
    );

    // executeOwnerRuns inspect resolves unique prefix and rejects ambiguous / too-short prefixes.
    const ownerCtx = {
      base,
      owner: "owner-2c",
      shutdown: new AbortController().signal,
      ctx: undefined,
      activeOverseer: () => undefined,
      report: () => undefined,
      scanCompletions: () => undefined,
    };
    const reply = await executeOwnerRuns(ownerCtx, { action: "inspect", id: "deadbeef" });
    assert.match(reply.content[0]?.text ?? "", new RegExp(`Agent run ${idC}:`));

    await assert.rejects(
      executeOwnerRuns(ownerCtx, { action: "inspect", id: "a1b2c3d4" }),
      new RegExp(`${idA}.*${idB}`),
    );
    await assert.rejects(
      executeOwnerRuns(ownerCtx, { action: "inspect", id: "deadbee" }),
      /Missing saved launch/,
    );

    // Legacy savedContinuation also rejects ambiguous >=8-char prefixes with full IDs.
    const ownerDir = path.join(root, "legacy-owner");
    fs.mkdirSync(ownerDir, { recursive: true });
    const manager = SessionManager.create(root, ownerDir);
    const ownerId = manager.getSessionId();
    const leg1 = "cafebabe-1111-4111-8111-111111111111";
    const leg2 = "cafebabe-2222-4222-8222-222222222222";
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "seed" }],
      timestamp: Date.now(),
    });
    manager.appendCustomEntry("subagent-run", { runId: leg1, ownerSessionId: ownerId });
    manager.appendCustomEntry("subagent-run", { runId: leg2, ownerSessionId: ownerId });
    const { ctx } = await createBoundSession(t, {
      cwd: root,
      agentDir: ownerDir,
      sessionManager: manager,
    });
    await assert.rejects(
      savedContinuation({
        id: "cafebabe",
        prompt: "resume",
        context: ctx,
        base,
        agentDir: root,
      }),
      new RegExp(`Ambiguous run ID prefix "cafebabe".*${leg1}.*${leg2}`),
    );
  },
);

nodeTest(
  "2D: renderInspection renders idle (warm-resident) for settled live actors, process live for running actors, and exited after shutdown",
  (t) => {
    const root = makeTempDir(t, "pi-subagents-2d-");
    const base = path.join(root, "owner-2d");
    fs.mkdirSync(base, { recursive: true });

    const id = "11223344-5566-4777-8888-9900aabbccdd";
    const launch = makeLaunch(base, "owner-2d", id, root);
    const dir = runDirectory(base, id);
    const token = "tok-2d";
    write(path.join(dir, "actor.lock", "process.json"), {
      ...ownIdentity(),
      token,
    });

    // Unsettled + live -> "process live" and process.state === "running".
    const runningReply = renderInspection(base, launch);
    const runningProc = recordAt(runningReply.details, "process");
    assert.ok(runningProc !== undefined);
    assert.equal(runningProc.live, true);
    assert.equal(runningProc.state, "running");
    assert.match(runningReply.content[0]?.text ?? "", /running; admission pending; process live\./);

    // Settled + live -> "idle (warm-resident)" and process.state === "idle (warm-resident)".
    writeResult(base, launch, "completed");
    const warmReply = renderInspection(base, launch);
    const warmProc = recordAt(warmReply.details, "process");
    assert.ok(warmProc !== undefined);
    assert.equal(warmProc.live, true);
    assert.equal(warmProc.state, "idle (warm-resident)");
    assert.match(
      warmReply.content[0]?.text ?? "",
      /completed; admission pending; idle \(warm-resident\)\./,
    );
    assert.doesNotMatch(warmReply.content[0]?.text ?? "", /process live\./);

    // Exit receipt written -> "process not observed live" and process.state === "exited".
    write(path.join(dir, `exit-${token}.json`), {
      pid: process.pid,
      code: 0,
      signal: null,
      at: Date.now(),
    });
    const exitedReply = renderInspection(base, launch);
    const exitedProc = recordAt(exitedReply.details, "process");
    assert.ok(exitedProc !== undefined);
    assert.equal(exitedProc.live, false);
    assert.equal(exitedProc.state, "exited");
    assert.match(
      exitedReply.content[0]?.text ?? "",
      /completed; admission pending; process not observed live\./,
    );
  },
);

nodeTest(
  "2E(b): deliver() sends routine agent-completion notices as followUp while preserving steer for agent-escalation notices",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-2e-");
    const base = path.join(root, "owner-2e");
    fs.mkdirSync(base, { recursive: true });

    const id = "55667788-1111-4111-8111-111111111111";
    const launch = makeLaunch(base, "owner-2e", id, root);
    writeResult(base, launch, "completed");

    const sessionManager = SessionManager.inMemory(root);
    const rec = notifications({ sessionManager }, base, "owner-2e");
    assert.equal(rec.notices.length, 1);
    assert.equal(rec.notices[0]?.message.customType, "agent-completion");

    const escalation: Completion = {
      owner: "owner-2e",
      id: "escalation:esc-1",
      deliverAs: "steer",
      message: {
        customType: "agent-escalation",
        display: true,
        content: "checkpoint paused",
      },
    };
    const note: Completion = {
      owner: "owner-2e",
      id: "note:note-1",
      wake: false,
      message: {
        customType: "overseer-note",
        display: true,
        content: "non-blocking note",
      },
    };

    const { pi, ctx } = await createBoundSession(t, {
      cwd: root,
      agentDir: root,
      sessionManager,
    });
    const sent: Array<{ customType: string; options: unknown }> = [];
    const spyPi: ExtensionAPI = {
      ...pi,
      sendMessage: (message, options) => {
        sent.push({ customType: message.customType, options });
      },
    };
    const busyCtx: ExtensionContext = {
      ...ctx,
      isIdle: () => false,
    };

    deliver(spyPi, busyCtx, [...rec.notices, escalation, note]);
    assert.deepEqual(sent, [
      {
        customType: "agent-completion",
        options: { triggerTurn: true, deliverAs: "followUp" },
      },
      {
        customType: "agent-escalation",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
      {
        customType: "overseer-note",
        options: { triggerTurn: false },
      },
    ]);
  },
);
