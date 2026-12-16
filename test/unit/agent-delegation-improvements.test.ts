import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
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
import {
  isHexRunPrefix,
  resolveRunId,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { renderInspection, renderInventory, renderReceipt } from "../../src/agent/view.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { isRecord, recordAt } from "../../src/shared/unknown.ts";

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

nodeTest(
  "inspection budgets the whole response without losing a byte; stop never echoes output",
  (t) => {
    const base = makeTempDir(t, "pages-");
    const launch = makeLaunch(base, "owner", "large", base);
    const file = path.join(runDirectory(base, launch.id), "output.txt");
    const output = "😀雪".repeat(39_000) + "\nshort".repeat(2_600);
    writeResult(base, launch, "completed");
    fs.writeFileSync(file, output);
    for (const length of [undefined, 262144]) {
      let offset = 0;
      const parts: string[] = [];
      while (offset < Buffer.byteLength(output)) {
        const page = renderInspection(base, launch, undefined, {
          offset,
          ...(length === undefined ? {} : { length }),
        });
        const text = page.content[0]?.text ?? "";
        assert.ok(Buffer.byteLength(text) <= 50 * 1024);
        assert.ok(text.split("\n").length <= 2000);
        const body = recordAt(page.details, "output");
        assert.ok(body && typeof body.text === "string" && body.text.length > 0);
        assert.ok(text.includes(body.text));
        parts.push(body.text);
        offset += Buffer.byteLength(body.text);
        if (offset < Buffer.byteLength(output)) {
          assert.equal(body.nextOffset, offset);
          assert.ok(text.endsWith(`offset=${offset}]`));
        } else {
          assert.equal(body.nextOffset, undefined);
        }
      }
      assert.equal(parts.join("") === output, true);
    }
    const past = renderInspection(base, launch, undefined, { offset: 999999 });
    assert.equal(past.isError, false);
    assert.match(past.content[0]?.text ?? "", /288600 bytes.*0-288599/);
    const stop = renderReceipt(base, launch, undefined, {
      stopAcknowledged: false,
      note: "Already complete.",
    });
    assert.ok(Buffer.byteLength(JSON.stringify(stop)) < 4096);
    assert.doesNotMatch(JSON.stringify(stop), /😀/);
    writeResult(base, launch, "failed", "diagnostic\n".repeat(60_000));
    const failed = renderInspection(base, launch);
    assert.equal(failed.isError, false);
    const message = failed.content[0]?.text ?? "";
    assert.ok(Buffer.byteLength(message) <= 50 * 1024 && message.split("\n").length <= 2000);
    assert.match(message, /: failed;/);
    assert.ok(message.endsWith("\nfailed"));
  },
);

nodeTest(
  "inspection page offsets count file bytes, including malformed UTF-8 before a line cut",
  (t) => {
    const base = makeTempDir(t, "raw-pages-");
    const launch = makeLaunch(base, "owner", "invalid", base);
    const file = path.join(runDirectory(base, launch.id), "output.txt");
    const raw = Buffer.concat([
      Buffer.from([0xff, 0x0a]),
      Buffer.from(Array.from({ length: 2600 }, (_, i) => `${i}\n`).join("")),
    ]);
    fs.writeFileSync(file, raw);
    const first = renderInspection(base, launch);
    const page = recordAt(first.details, "output");
    assert.ok(page && typeof page.text === "string" && typeof page.nextOffset === "number");
    assert.ok(page.nextOffset < raw.length);
    assert.equal(raw[page.nextOffset - 1], 0x0a, "cursor immediately follows the actual newline");
    assert.equal(page.text, raw.subarray(0, page.nextOffset).toString("utf8"));
    const second = renderInspection(base, launch, undefined, { offset: page.nextOffset });
    const last = recordAt(second.details, "output");
    assert.ok(last && typeof last.text === "string");
    assert.equal(last.nextOffset, undefined);
    assert.equal(page.text + last.text, raw.toString("utf8"));

    // One malformed byte can consume three bytes in the model response.
    fs.writeFileSync(file, Buffer.alloc(40_000, 0xff));
    const expanded = renderInspection(base, launch);
    const invalid = recordAt(expanded.details, "output");
    assert.ok(invalid && typeof invalid.text === "string" && invalid.text.length > 0);
    assert.equal(invalid.nextOffset, invalid.text.length);
    assert.ok(Buffer.byteLength(expanded.content[0]?.text ?? "") <= 50 * 1024);
  },
);

nodeTest("inspection inside the final UTF-8 character reports the valid range", (t) => {
  const base = makeTempDir(t, "trailing-");
  const launch = makeLaunch(base, "owner", "emoji", base);
  fs.writeFileSync(path.join(runDirectory(base, launch.id), "output.txt"), "abc😀");
  const reply = renderInspection(base, launch, undefined, { offset: 6 });
  assert.equal(reply.isError, false);
  assert.match(reply.content[0]?.text ?? "", /7 bytes.*0-6/);
});

async function createBoundSession(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly sessionManager: SessionManager;
    readonly settingsManager?: SettingsManager | undefined;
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
    settingsManager: options.settingsManager ?? SettingsManager.inMemory(),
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
  return { session, core, pi: capturedApi, ctx: capturedCtx };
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

    // In-memory / runtime-overridden effective settings win via lazy modelThinkingLevel lookup,
    // and same-model delegation never invokes the lookup.
    let lookupCalls = 0;
    const { pi } = await createBoundSession(t, {
      cwd,
      agentDir: root,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({
        modelThinkingLevels: {
          "test-anth/claude-opus-5-5": "low",
        },
      }),
    });
    const lazyLookup = (provider: string, id: string) => {
      lookupCalls++;
      return pi.getSettings().modelThinkingLevels?.[`${provider}/${id}`];
    };
    const sameModelLaunch = await prepareLaunch({
      input: { prompt: "check" },
      context,
      base,
      owner: "owner-2a",
      agentDir,
      thinking: "high",
      modelThinkingLevel: lazyLookup,
      executionCwd: cwd,
    });
    assert.equal(sameModelLaunch.thinking, "high");
    assert.equal(lookupCalls, 0);
    const inMemoryOverrideLaunch = await prepareLaunch({
      input: { prompt: "check", model: "test-anth/claude-opus-5-5" },
      context,
      base,
      owner: "owner-2a",
      agentDir,
      thinking: "high",
      modelThinkingLevel: lazyLookup,
      executionCwd: cwd,
    });
    assert.equal(inMemoryOverrideLaunch.thinking, "low");
    assert.equal(lookupCalls, 1);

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
  "2B: clears workingOn on manual session_compact and committed Posthorse explicit reset drafts while preserving automatic compactions",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-2b-");
    const sessionManager = SessionManager.inMemory(root);
    let lifecycle: IntercomLifecycle | undefined;
    const updates: Array<string | undefined> = [];
    let pendingResetReason: "explicit" | "threshold" | undefined;

    const { session, core } = await createBoundSession(t, {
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
          syncModel: () => undefined,
          syncStatus: () => undefined,
        };
        const journal = {
          clearNative: () => undefined,
          consume: () => undefined,
          queued: () => [],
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
        // Simulate Posthorse's turn_end boundary draft committed via Pi's _commitBoundaryDrafts.
        pi.on("turn_end", () => {
          const reason = pendingResetReason;
          pendingResetReason = undefined;
          if (reason === undefined) {
            return;
          }
          return {
            entries: [
              {
                type: "compaction",
                summary: reason === "explicit" ? "Fresh context." : "Automatic rollover.",
                firstKeptEntryId: null,
                tokensBefore: 1000,
                fromExtension: true,
                details: { posthorse: 1, reason },
              },
            ],
          };
        });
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

    // Committed automatic Posthorse boundary draft preserves workingOn.
    lifecycle.setWorkingOn("ongoing refactor");
    pendingResetReason = "threshold";
    core.setResponses([fauxAssistantMessage("Continuing after auto rollover.")]);
    await session.prompt("auto rollover turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, "ongoing refactor");
    assert.equal(updates.length, 1);
    const preResetLeaf = sessionManager.getLeafId();
    assert.ok(preResetLeaf !== null);

    // Committed explicit Posthorse boundary draft (model-initiated new_context) clears workingOn.
    pendingResetReason = "explicit";
    core.setResponses([fauxAssistantMessage("Resetting context.")]);
    await session.prompt("explicit reset turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, undefined);
    assert.equal(lifecycle.workingOnUpdatedAt, undefined);
    assert.deepEqual(updates, [undefined, undefined]);
    const postResetLeaf = sessionManager.getLeafId();
    assert.ok(postResetLeaf !== null);

    // Navigating via /tree from pre-reset history (with a claim published there) into existing
    // history containing an already-committed Posthorse reset preserves the active claim.
    await session.navigateTree(preResetLeaf, { summarize: false });
    lifecycle.setWorkingOn("pre-reset branch task");
    await session.navigateTree(postResetLeaf, { summarize: false });
    assert.equal(lifecycle.workingOn, "pre-reset branch task");

    // A new claim published after the explicit reset persists across subsequent turns.
    lifecycle.setWorkingOn("post-reset task");
    core.setResponses([fauxAssistantMessage("Working on new task.")]);
    await session.prompt("next task turn", { expandPromptTemplates: false });
    assert.equal(lifecycle.workingOn, "post-reset task");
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
    // Cross-source collision: one native run + one saved legacy run sharing an 8-char prefix
    // must fail fast as ambiguous on continue instead of silently routing to the native run.
    const nativeCross = "feedface-1111-4111-8111-111111111111";
    const legacyCross = "feedface-2222-4222-8222-222222222222";
    const crossBase = path.join(root, ownerId);
    fs.mkdirSync(crossBase, { recursive: true });
    makeLaunch(crossBase, ownerId, nativeCross, root);
    manager.appendCustomEntry("subagent-run", { runId: legacyCross, ownerSessionId: ownerId });
    let continueSavedCalled = false;
    await assert.rejects(
      executeOwnerRuns(
        {
          base: crossBase,
          owner: ownerId,
          shutdown: new AbortController().signal,
          ctx,
          activeOverseer: () => undefined,
          report: () => undefined,
          scanCompletions: () => undefined,
          continueSaved: async () => {
            continueSavedCalled = true;
            return { content: [{ type: "text", text: "unexpected" }], details: {} };
          },
        },
        { action: "continue", id: "feedface", prompt: "resume" },
      ),
      new RegExp(`Ambiguous run ID prefix "feedface".*${nativeCross}.*${legacyCross}`),
    );
    assert.equal(continueSavedCalled, false);
  },
);

nodeTest(
  "2D: renderInspection reports conversation worker state across running continuations, stopping markers, warm-resident idle, and exit",
  async (t) => {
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

    // Settled + live (no active continuation, not stopping) -> "idle (warm-resident)".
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

    // An unlinked newer launch (e.g. interrupted before successor.json was written) must not make
    // inventory list report the settled root's warm-resident worker as "running".
    const orphanId = "22334455-6677-4888-9999-aabbccddeeff";
    const orphanDir = runDirectory(base, orphanId);
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanLaunch: Launch = {
      ...launch,
      id: orphanId,
      predecessor: launch.id,
      createdAt: launch.createdAt + 10_000,
    };
    write(path.join(orphanDir, "launch.json"), orphanLaunch, true);
    const inventoryReply = await renderInventory(base, [launch, orphanLaunch], undefined, {});
    assert.ok(isRecord(inventoryReply.details) && Array.isArray(inventoryReply.details.runs));
    for (const row of inventoryReply.details.runs) {
      const proc = recordAt(row, "process");
      assert.ok(proc !== undefined);
      assert.equal(proc.live, true);
      assert.equal(proc.state, "idle (warm-resident)");
    }
  },
);

nodeTest(
  "2D: renderInspection reports running across active continuations, stopping while exiting, and exited after exit receipt",
  (t) => {
    const root = makeTempDir(t, "pi-subagents-2d-chain-");
    const base = path.join(root, "owner-2d-chain");
    fs.mkdirSync(base, { recursive: true });

    const id = "33445566-7788-4999-8000-112233445566";
    const launch = makeLaunch(base, "owner-2d-chain", id, root);
    const dir = runDirectory(base, id);
    const token = "tok-2d-chain";
    write(path.join(dir, "actor.lock", "process.json"), {
      ...ownIdentity(),
      token,
    });
    writeResult(base, launch, "completed");

    // Completed predecessor while an unsettled continuation shares the same worker -> BOTH report "running" / "process live".
    const next = successor(base, launch, "follow up");
    assert.ok(next !== undefined);
    const predWhileBusy = renderInspection(base, launch);
    const predBusyProc = recordAt(predWhileBusy.details, "process");
    assert.ok(predBusyProc !== undefined);
    assert.equal(predBusyProc.live, true);
    assert.equal(predBusyProc.state, "running");
    assert.match(
      predWhileBusy.content[0]?.text ?? "",
      /completed; admission pending; process live\./,
    );
    const succWhileBusy = renderInspection(base, next);
    const succBusyProc = recordAt(succWhileBusy.details, "process");
    assert.ok(succBusyProc !== undefined);
    assert.equal(succBusyProc.state, "running");

    // Continuation fails and worker publishes stopping marker before exiting -> "stopping" / "process stopping".
    write(path.join(dir, `stopping-${token}.json`), { at: Date.now() });
    writeResult(base, next, "failed", "fatal provider error");
    const stoppingReply = renderInspection(base, next);
    const stoppingProc = recordAt(stoppingReply.details, "process");
    assert.ok(stoppingProc !== undefined);
    assert.equal(stoppingProc.live, true);
    assert.equal(stoppingProc.state, "stopping");
    assert.match(
      stoppingReply.content[0]?.text ?? "",
      /failed; admission pending; process stopping\./,
    );
    assert.doesNotMatch(stoppingReply.content[0]?.text ?? "", /idle \(warm-resident\)/);

    // Exit receipt written -> "process not observed live" and process.state === "exited".
    write(path.join(dir, `exit-${token}.json`), {
      pid: process.pid,
      code: 0,
      signal: null,
      at: Date.now(),
    });
    const exitedReply = renderInspection(base, next);
    const exitedProc = recordAt(exitedReply.details, "process");
    assert.ok(exitedProc !== undefined);
    assert.equal(exitedProc.live, false);
    assert.equal(exitedProc.state, "exited");
    assert.match(
      exitedReply.content[0]?.text ?? "",
      /failed; admission pending; process not observed live\./,
    );
  },
);

nodeTest(
  "2E(b): deliver() always delivers completions, escalations, and Overseer notes via steer",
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
      message: {
        customType: "agent-escalation",
        display: true,
        content: "checkpoint paused",
      },
    };
    const note: Completion = {
      owner: "owner-2e",
      id: "note:note-1",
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

    const batch = [...rec.notices, escalation, note];
    deliver(spyPi, busyCtx, batch);
    assert.deepEqual(sent, [
      {
        customType: "agent-completion",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
      {
        customType: "agent-escalation",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
      {
        customType: "overseer-note",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
    ]);

    sent.length = 0;
    const idleCtx: ExtensionContext = {
      ...ctx,
      isIdle: () => true,
    };
    deliver(spyPi, idleCtx, batch);
    assert.deepEqual(sent, [
      {
        customType: "agent-completion",
        options: { triggerTurn: false, deliverAs: "steer" },
      },
      {
        customType: "agent-escalation",
        options: { triggerTurn: false, deliverAs: "steer" },
      },
      {
        customType: "overseer-note",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
    ]);
  },
);

nodeTest(
  "notifications() queues blocking escalations ahead of routine Overseer notes across unfinished runs",
  async (t) => {
    const root = makeTempDir(t, "pi-subagents-esc-priority-");
    const owner = "owner-esc-priority";
    const base = path.join(root, owner);
    fs.mkdirSync(base, { recursive: true });

    const runA = "11111111-1111-4111-8111-111111111111";
    const runB = "22222222-2222-4222-8222-222222222222";
    const launchA = makeLaunch(base, owner, runA, root);
    const launchB = makeLaunch(base, owner, runB, root);
    const overseer = { enabled: true as const, judge: "auto" as const };
    write(path.join(runDirectory(base, runA), "launch.json"), { ...launchA, overseer });
    write(path.join(runDirectory(base, runB), "launch.json"), { ...launchB, overseer });

    write(path.join(runDirectory(base, runA), "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-run-a",
          runId: runA,
          owner,
          at: Date.now(),
          model: "test-provider/test-model",
          findings: [
            {
              kind: "invented_constraint",
              file: "src/a.ts",
              excerpt: "const a = 1;",
              why: "Non-blocking heads-up on run A.",
              blocking: false,
            },
          ],
        },
      ],
    });
    write(path.join(runDirectory(base, runB), "escalation.json"), {
      id: "esc-run-b",
      runId: runB,
      owner,
      at: Date.now(),
      pauseNumber: 1,
      kind: "skeptic",
      summary: "Blocking pause on run B.",
      changedFiles: ["src/b.ts"],
      diffExcerpt: "+const b = 2;",
      diffDigest: "digest-b",
      since: "launch",
    });

    const sessionManager = SessionManager.inMemory(root);
    const rec = notifications({ sessionManager }, base, owner);
    assert.deepEqual(
      rec.notices.map((notice) => ({ id: notice.id, customType: notice.message.customType })),
      [
        { id: "escalation:esc-run-b", customType: "agent-escalation" },
        { id: "note:note-run-a", customType: "overseer-note" },
      ],
    );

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
    deliver(spyPi, { ...ctx, isIdle: () => false }, rec.notices);
    assert.deepEqual(sent, [
      {
        customType: "agent-escalation",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
      {
        customType: "overseer-note",
        options: { triggerTurn: true, deliverAs: "steer" },
      },
    ]);
  },
);
