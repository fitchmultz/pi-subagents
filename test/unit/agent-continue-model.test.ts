import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import {
  AgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { resolveContinuationTarget } from "../../src/agent/launch.ts";
import { Parking } from "../../src/agent/parking.ts";
import { actor, inspectActorClaim } from "../../src/agent/process.ts";
import { launchAt, list, ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, record, text, textAt } from "../support/assertions.ts";
import { until } from "../support/single-agent-runtime.ts";

const carbon = "google/gemini-4-carbon";
const neon = "google/gemini-4-neon";
const other = "google/gemini-4-other";
const astra = "chatgpt-rotate/gpt-6.3-astra";
const supportsPersistent =
  typeof Reflect.get(AgentSession.prototype, "setPersistent") === "function";

function installMultiModelProvider(agentDir: string): void {
  const extensions = path.join(agentDir, "extensions");
  fs.mkdirSync(extensions, { recursive: true });
  fs.writeFileSync(
    path.join(extensions, "models.js"),
    `
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import fs from "node:fs";

export default function models(pi) {
  pi.on("session_start", (_, ctx) => {
    const watcher = fs.watch(".", (_, file) => {
      if (file === "drift-model" && fs.existsSync(file)) {
        const target = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.unlinkSync(file);
        void pi.setModel(ctx.modelRegistry.find("google", target));
      }
    });
    pi.on("session_shutdown", () => watcher.close());
  });
  for (const [provider, api, modelList] of [
    ["google", "google-interactions", [
      { id: "gemini-4-carbon", reasoning: true },
      { id: "gemini-4-neon", reasoning: true },
      { id: "gemini-4-other", reasoning: true },
    ]],
    ["chatgpt-rotate", "openai-codex-responses", [
      { id: "gpt-6.3-astra", reasoning: true },
    ]],
  ]) {
    const core = createFauxCore({ provider, api, models: modelList });
    core.setResponses(Array(32).fill(async (_context, options) => {
      const reply = fauxAssistantMessage(JSON.stringify({
        provider,
        model: options.modelId ?? options.model ?? modelList[0].id,
        thinking: options.reasoning,
        persistent: options.persistent === true,
      }));
      if (provider === "chatgpt-rotate") {
        reply.persistentDeadline = { deadline: "2030-01-01T00:00:00Z", reason: "activated" };
      }
      return reply;
    }));
    pi.registerProvider(createProvider({
      id: provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models.map((model) =>
        provider === "chatgpt-rotate"
          ? { ...model, compat: { supportsPersistentMode: true } }
          : model
      ),
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }));
  }
}
`,
  );
}

nodeTest(
  "Parking skips stale parked state on explicit model change but keeps unrequested drift check",
  async () => {
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "park-model-"));
    const base = path.join(root, "runs");
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const runId = "run-root";
    const dir = path.join(base, runId);
    fs.mkdirSync(dir, { recursive: true });
    const sessionFile = path.join(dir, "child.jsonl");
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-model", timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`,
    );
    const makeLaunch = (
      id: string,
      provider: string,
      model: string,
      predecessor?: string,
    ): Launch => ({
      version: 1,
      id,
      rootId: runId,
      ...(predecessor !== undefined ? { predecessor } : {}),
      owner: "owner-1",
      cwd,
      agentDir: root,
      sdk: packageRoot(),
      entry: path.join(root, "entry.js"),
      sessionFile,
      sessionId: "sess-model",
      prompt: "Task",
      context: "fresh",
      provider,
      model,
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    });
    const initial = makeLaunch(runId, "google", "gemini-4-carbon");
    write(path.join(dir, "launch.json"), initial);
    const switched = makeLaunch("run-switched", "google", "gemini-4-neon", runId);
    write(path.join(base, switched.id, "launch.json"), switched);
    const sameModel = makeLaunch("run-same", "google", "gemini-4-carbon", runId);
    write(path.join(base, sameModel.id, "launch.json"), sameModel);

    const stateFile = path.join(fs.realpathSync(dir), "working-tok.json");
    const stateBytes = Buffer.from(
      JSON.stringify({
        header: { type: "session", version: 3, id: "sess-model", cwd },
        sessionFile,
        leafId: null,
        entries: [],
      }),
    );
    fs.writeFileSync(stateFile, stateBytes);
    const digest = createHash("sha256").update(stateBytes).digest("hex");
    write(path.join(dir, "parked.json"), {
      token: "tok",
      cwd,
      provider: "google",
      model: "gemini-4-carbon",
      state: stateFile,
      digest,
      sessionId: "sess-model",
      leafId: null,
    });

    const sdk = await loadSDK(packageRoot());
    let openedParked = 0;
    const fakeSdk = {
      ...sdk,
      readWorkingSession: () => ({
        header: {
          type: "session" as const,
          version: 3,
          id: "sess-model",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd,
        },
        sessionFile,
        leafId: null,
        entries: [],
      }),
      openWorkingSession: () => {
        openedParked++;
        return SessionManager.inMemory(cwd);
      },
    };

    // Same launch model keeps parked state so assertLaunchModel can catch silent drift.
    new Parking(base, sameModel, "tok-same", fakeSdk).open();
    assert.equal(openedParked, 1);

    // Explicit model change skips stale parked state and opens the journal cleanly.
    const switchedParking = new Parking(base, switched, "tok-switched", fakeSdk);
    switchedParking.open();
    assert.equal(openedParked, 1);
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), true);
    switchedParking.adopt();
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), false);
    assert.equal(fs.existsSync(stateFile), false);

    // Legacy parked.json without provider/model falls back to comparing predecessor launch.
    fs.writeFileSync(stateFile, stateBytes);
    write(path.join(dir, "parked.json"), {
      token: "tok",
      cwd,
      state: stateFile,
      digest,
      sessionId: "sess-model",
      leafId: null,
    });
    new Parking(base, switched, "tok-legacy", fakeSdk).open();
    assert.equal(openedParked, 1);
  },
);

nodeTest(
  "parked model switch validates fixed-mode deadlines against the journal tip rather than stale parked entries",
  async (t) => {
    const sdk = await loadSDK(packageRoot());
    const writeWorking = sdk.writeWorkingSession;
    if (typeof writeWorking !== "function" || typeof sdk.readWorkingSession !== "function") {
      t.skip("requires host working-session parking support");
      return;
    }
    const root = fs.mkdtempSync(path.join(text(process.env.HOME), "park-deadline-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "cwd");
    const base = path.join(root, "runs");
    const runId = "run-parked-deadline";
    const dir = path.join(base, runId);
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    installMultiModelProvider(agentDir);

    const services = await createAgentSessionServices({ cwd, agentDir });
    const carbonModel = services.modelRuntime.getModel("google", "gemini-4-carbon");
    const astraModel = services.modelRuntime.getModel("chatgpt-rotate", "gpt-6.3-astra");
    assert.ok(carbonModel && astraModel);
    const manager = SessionManager.create(cwd, dir);
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: manager,
      model: carbonModel,
      thinkingLevel: "low",
    });
    const sessionFile = manager.getSessionFile();
    assert.ok(sessionFile !== undefined);
    // Put a hosted deadline for Astra at the physical journal tip, then branch back
    // before parking so the parked cut's leafId excludes the deadline while the journal tip keeps it.
    const rootEntryId = manager.appendMessage({
      role: "user",
      content: "Before branch",
      timestamp: Date.now(),
    });
    const hostedReply = {
      ...fauxAssistantMessage("Hosted reply"),
      api: astraModel.api,
      provider: astraModel.provider,
      model: astraModel.id,
      persistentDeadline: { deadline: "2030-01-01T00:00:00Z", reason: "activated" as const },
    };
    manager.appendMessage(hostedReply);
    manager.branch(rootEntryId);
    type Hold = {
      readonly state: Parameters<typeof writeWorking>[1];
      readonly release: () => Promise<void>;
    };
    const isParkable = (
      value: unknown,
    ): value is { acquireWorkingSession: (options: object) => Promise<Hold> } =>
      typeof value === "object" &&
      value !== null &&
      "acquireWorkingSession" in value &&
      typeof Reflect.get(value, "acquireWorkingSession") === "function";
    try {
      assert.ok(isParkable(session));
      const hold = await session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        assert.equal(hold.state.leafId, rootEntryId);
        const stateFile = path.join(fs.realpathSync(dir), "working-stale.json");
        writeWorking(stateFile, hold.state);
        const digest = createHash("sha256").update(fs.readFileSync(stateFile)).digest("hex");
        write(path.join(dir, "parked.json"), {
          token: "stale",
          cwd,
          provider: "google",
          model: "gemini-4-carbon",
          state: stateFile,
          digest,
          sessionId: manager.getSessionId(),
          leafId: hold.state.leafId,
        });
      } finally {
        await hold.release();
      }
    } finally {
      await Promise.try(session.dispose.bind(session));
    }

    const launch: Launch = {
      version: 1,
      id: runId,
      rootId: runId,
      owner: "owner-1",
      cwd,
      agentDir,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile,
      sessionId: manager.getSessionId(),
      prompt: "Task",
      context: "fresh",
      provider: "google",
      model: "gemini-4-carbon",
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(dir, "launch.json"), launch);

    await assert.rejects(
      resolveContinuationTarget(base, launch, { model: astra }),
      /persistent: true.*context: "fresh"/,
    );
  },
);

nodeTest(
  "settled continue supports model overrides with thinking defaults, suffixes, persistent resets, actor replacement, and drift protection",
  async (t) => {
    const agentDir = getPiAgentDir();
    const cwd = text(process.env.HOME);
    installMultiModelProvider(agentDir);
    write(path.join(agentDir, "settings.json"), {
      modelThinkingLevels: {
        [carbon]: "max",
        [neon]: "xhigh",
      },
    });
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [agents] },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const initialModel = services.modelRuntime.getModel("google", "gemini-4-carbon");
    assert.ok(initialModel);
    const sessionManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: initialModel,
      thinkingLevel: "low",
    });
    t.after(async () => {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await Promise.try(session.dispose.bind(session));
    });
    await session.bindExtensions({ mode: "print" });

    const owner = sessionManager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const execute = async (name: string, args: object) => {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool);
      const prepared: unknown = tool.prepareArguments ? tool.prepareArguments(args) : args;
      assert.ok(typeof prepared === "object" && prepared !== null);
      return tool.execute("test", prepared);
    };
    const call = async (name: string, args: object) => textAt((await execute(name, args)).content);
    const settled = (id: string) => fs.existsSync(path.join(base, id, "result.json"));
    const output = async (id: string) => {
      await until(() => settled(id), `run ${id} settles`);
      return record(json(fs.readFileSync(path.join(base, id, "output.txt"), "utf8")));
    };
    const run = (id: string, args: object) =>
      call("agent_runs", { action: "continue", id, prompt: "Continue", ...args });

    // 1. Start on carbon with thinking: low.
    const rootReceipt = json(
      await call("delegate", { prompt: "Start", model: carbon, thinking: "low" }),
    );
    const rootId = text(rootReceipt.id);
    const rootLaunch = launchAt(base, rootId, owner);
    assert.equal(rootLaunch.model, "gemini-4-carbon");
    assert.equal(rootLaunch.thinking, "low");
    await output(rootId);
    const firstActor = actor(base, rootLaunch);
    assert.ok(firstActor);

    // 2. Passing model: "null" and thinking: "null" strips both and stays on the same actor/model.
    const nullReceipt = json(await run(rootId, { model: "null", thinking: "null" }));
    const nullId = text(nullReceipt.id);
    const nullLaunch = launchAt(base, nullId, owner);
    assert.equal(nullLaunch.provider, "google");
    assert.equal(nullLaunch.model, "gemini-4-carbon");
    assert.equal(nullLaunch.thinking, "low");
    assert.equal(nullReceipt.diagnostics, undefined);
    await output(nullId);
    assert.equal(actor(base, rootLaunch)?.token, firstActor.token);

    // 3. Same explicit model keeps launch.thinking ("low") instead of pulling modelThinkingLevels["max"].
    const sameReceipt = json(await run(nullId, { model: carbon }));
    const sameId = text(sameReceipt.id);
    const sameLaunch = launchAt(base, sameId, owner);
    assert.equal(sameLaunch.thinking, "low");
    assert.equal(sameReceipt.diagnostics, undefined);
    await output(sameId);
    assert.equal(actor(base, rootLaunch)?.token, firstActor.token);

    // 4. Different model with configured modelThinkingLevels uses xhigh, replaces actor, and warns on cache miss.
    const neonReceipt = json(await run(sameId, { model: neon }));
    const neonId = text(neonReceipt.id);
    const neonLaunch = launchAt(base, neonId, owner);
    assert.equal(neonLaunch.provider, "google");
    assert.equal(neonLaunch.model, "gemini-4-neon");
    assert.equal(neonLaunch.thinking, "xhigh");
    assert.equal(launchAt(base, sameId, owner).model, "gemini-4-carbon");
    assert.ok(
      Array.isArray(neonReceipt.diagnostics) &&
        neonReceipt.diagnostics.some(
          (item) =>
            typeof item === "string" && /Switching model .* may invalidate prompt cache/.test(item),
        ),
    );
    await output(neonId);
    const secondActor = actor(base, neonLaunch);
    assert.ok(secondActor);
    assert.notEqual(secondActor.token, firstActor.token);
    assert.equal(inspectActorClaim(base, neonLaunch).process?.model?.id, "gemini-4-neon");

    // 5. Different model without modelThinkingLevels falls back to previous run's thinking ("xhigh").
    const otherReceipt = json(await run(neonId, { model: other }));
    const otherId = text(otherReceipt.id);
    const otherLaunch = launchAt(base, otherId, owner);
    assert.equal(otherLaunch.model, "gemini-4-other");
    assert.equal(otherLaunch.thinking, "xhigh");
    await output(otherId);

    // 6. Suffix parsing and conflict checks follow the host's resolveModelReference capability.
    const sdk = await loadSDK(packageRoot());
    if (typeof sdk.resolveModelReference === "function") {
      await assert.rejects(
        run(otherId, { model: `${neon}:low`, thinking: "high" }),
        /thinking conflicts with the model's thinking suffix/,
      );
      const suffixReceipt = json(await run(otherId, { model: `${neon}:medium` }));
      const suffixId = text(suffixReceipt.id);
      assert.equal(launchAt(base, suffixId, owner).model, "gemini-4-neon");
      assert.equal(launchAt(base, suffixId, owner).thinking, "medium");
      await output(suffixId);
    } else {
      await assert.rejects(
        run(otherId, { model: `${neon}:medium` }),
        /native thinking-suffix support/,
      );
    }

    // 7. Persistent mode resets to false when switching away from Astra, rejects explicit persistent: true
    // on non-Astra, enforces same-model persistent+thinking conflict, and validates hosted deadlines on target model.
    if (supportsPersistent) {
      const astraReceipt = json(await run(otherId, { model: astra, persistent: true }));
      const astraId = text(astraReceipt.id);
      const astraLaunch = launchAt(base, astraId, owner);
      assert.equal(astraLaunch.persistent, true);
      assert.equal((await output(astraId)).persistent, true);

      await assert.rejects(
        run(astraId, { model: astra, thinking: "high" }),
        /persistent: true cannot be combined with thinking/,
      );
      await assert.rejects(
        run(astraId, { model: neon, persistent: true }),
        /does not support persistent mode/,
      );
      const beforeReset = list(base);
      const resetReceipt = json(await run(astraId, { model: neon, thinking: "high" }));
      const resetId = text(resetReceipt.id);
      const resetLaunch = launchAt(base, resetId, owner);
      assert.equal(resetLaunch.model, "gemini-4-neon");
      assert.equal(resetLaunch.thinking, "high");
      assert.equal(resetLaunch.persistent, false);
      assert.equal((await output(resetId)).persistent, false);
      assert.equal(list(base).length, beforeReset.length + 1);

      // Returning to Astra with omitted persistent resets persistent: false, which triggers hosted deadline guard.
      await assert.rejects(run(resetId, { model: astra }), /persistent: true.*context: "fresh"/);
      const backToAstra = json(await run(resetId, { model: astra, persistent: true }));
      const backId = text(backToAstra.id);
      assert.equal(launchAt(base, backId, owner).persistent, true);
      assert.equal((await output(backId)).persistent, true);
    } else {
      await assert.rejects(
        run(otherId, { model: astra, persistent: true }),
        /requires Fitch Pi persistent mode support/,
      );
    }

    // 8. Explicit same-model continue still catches unrequested resident model drift.
    const latestId = list(base).find((id) => !fs.existsSync(path.join(base, id, "successor.json")));
    assert.ok(latestId !== undefined);
    const latestLaunch = launchAt(base, latestId, owner);
    const driftTarget = `${latestLaunch.provider}/${latestLaunch.model}`;
    const driftedModel =
      latestLaunch.model === "gemini-4-other" ? "gemini-4-neon" : "gemini-4-other";
    // Publish by rename so the resident can't consume an empty file on creation.
    write(path.join(cwd, "drift-model"), driftedModel);
    await until(
      () => inspectActorClaim(base, latestLaunch).process?.model?.id === driftedModel,
      "resident drifts to another model between turns",
    );
    await assert.rejects(run(latestId, { model: driftTarget }), /model snapshot changed/);
  },
);
