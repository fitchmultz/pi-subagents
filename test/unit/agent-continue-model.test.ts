import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import {
  AgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { processSchema, readySchema, type Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { resolveContinuationTarget } from "../../src/agent/launch.ts";
import { Parking } from "../../src/agent/parking.ts";
import { actor, inspectActorClaim } from "../../src/agent/process.ts";
import { launchAt, list, ownerDirectory, read, write } from "../../src/agent/storage.ts";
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
  "Parking skips stale parked state on explicit model change, preserves drift checks, and validates deadlines against the journal tip",
  async (t) => {
    const root = fs.mkdtempSync(path.join(text(process.env["HOME"]), "park-model-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "cwd");
    const base = path.join(root, "runs");
    const runId = "run-root";
    const dir = path.join(base, runId);
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    installMultiModelProvider(agentDir);

    const sdk = await loadSDK(packageRoot());
    const writeWorking = sdk.writeWorkingSession;
    const canPark =
      typeof writeWorking === "function" &&
      typeof sdk.readWorkingSession === "function" &&
      typeof sdk.openWorkingSession === "function";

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
    // before parking so the parked cut excludes the deadline while the journal tip keeps it.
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
    const tipEntryId = manager.appendMessage(hostedReply);
    const stateFile = path.join(fs.realpathSync(dir), "working-stale.json");
    try {
      if (canPark) {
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
        assert.ok(isParkable(session));
        const hold = await session.acquireWorkingSession({
          boundary: "settled",
          entries: "journal",
        });
        try {
          assert.equal(hold.state.leafId, rootEntryId);
          writeWorking(stateFile, hold.state);
        } finally {
          await hold.release();
        }
      } else {
        fs.writeFileSync(stateFile, "{}\n");
      }
    } finally {
      await Promise.try(session.dispose.bind(session));
    }

    const sessionId = manager.getSessionId();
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
      agentDir,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionFile,
      sessionId,
      prompt: "Task",
      context: "fresh",
      provider,
      model,
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    });
    const initial = makeLaunch(runId, "google", "gemini-4-carbon");
    const switched = makeLaunch("run-switched", "google", "gemini-4-neon", runId);
    const sameModel = makeLaunch("run-same", "google", "gemini-4-carbon", runId);
    write(path.join(dir, "launch.json"), initial);
    write(path.join(base, switched.id, "launch.json"), switched);
    write(path.join(base, sameModel.id, "launch.json"), sameModel);

    const stateBytes = fs.readFileSync(stateFile);
    const digest = createHash("sha256").update(stateBytes).digest("hex");
    const writeParked = (includeModel: boolean) => {
      fs.writeFileSync(stateFile, stateBytes);
      write(path.join(dir, "parked.json"), {
        token: "stale",
        cwd,
        ...(includeModel ? { provider: "google", model: "gemini-4-carbon" } : {}),
        state: stateFile,
        digest,
        sessionId,
        leafId: rootEntryId,
      });
    };

    writeParked(true);
    if (canPark) {
      await assert.rejects(
        resolveContinuationTarget(base, initial, { model: astra }),
        /persistent: true.*context: "fresh"/,
      );
      // Same launch model keeps parked state so assertLaunchModel can catch silent drift.
      const sameParking = new Parking(base, sameModel, "tok-same", sdk);
      assert.equal(sameParking.open().getLeafId(), rootEntryId);
      assert.ok(sameParking.saved !== undefined);
      assert.equal(sameParking.preservesParkedCut, true);
    } else {
      assert.throws(
        () => new Parking(base, sameModel, "tok-same", sdk).open(),
        /Parked working state needs the Pi fork that saved it/,
      );
    }

    // Explicit model change skips stale parked state and opens the journal tip cleanly.
    const switchedParking = new Parking(base, switched, "tok-switched", sdk);
    assert.equal(switchedParking.open().getLeafId(), tipEntryId);
    assert.equal(switchedParking.saved, undefined);
    assert.equal(switchedParking.preservesParkedCut, false);
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), true);
    switchedParking.adopt();
    assert.equal(fs.existsSync(path.join(dir, "parked.json")), false);
    assert.equal(fs.existsSync(stateFile), false);

    // Legacy parked.json without provider/model falls back to comparing predecessor launch.
    writeParked(false);
    const legacySwitched = new Parking(base, switched, "tok-legacy", sdk);
    assert.equal(legacySwitched.open().getLeafId(), tipEntryId);
    assert.equal(legacySwitched.saved, undefined);
  },
);

nodeTest(
  "settled continue supports model overrides with thinking defaults, suffixes, persistent resets, actor replacement, and drift protection",
  async (t) => {
    const agentDir = getPiAgentDir();
    const cwd = text(process.env["HOME"]);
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
    const rootId = text(rootReceipt["id"]);
    const rootLaunch = launchAt(base, rootId, owner);
    assert.equal(rootLaunch.model, "gemini-4-carbon");
    assert.equal(rootLaunch.thinking, "low");
    await output(rootId);
    const firstActor = actor(base, rootLaunch);
    assert.ok(firstActor);
    const decisions = () =>
      sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === "agent-results-handled"
            ? [entry.data]
            : [],
        );
    await until(
      () =>
        sessionManager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === "agent-completion" &&
              record(entry.details)["id"] === rootId,
          ),
      "first report published",
    );
    await assert.rejects(run(rootId, { model: "unknown/no-such-model" }), /is unavailable/u);
    assert.deepEqual(decisions(), []);

    // 2. Passing model: "null" and thinking: "null" strips both and stays on the same actor/model.
    const nullReceipt = json(await run(rootId, { model: "null", thinking: "null" }));
    assert.deepEqual(decisions(), [{ owner, ids: [rootId] }]);
    const nullId = text(nullReceipt["id"]);
    const nullLaunch = launchAt(base, nullId, owner);
    assert.equal(nullLaunch.provider, "google");
    assert.equal(nullLaunch.model, "gemini-4-carbon");
    assert.equal(nullLaunch.thinking, "low");
    assert.equal(nullReceipt["diagnostics"], undefined);
    await output(nullId);
    assert.equal(actor(base, rootLaunch)?.token, firstActor.token);

    // 3. Same explicit model keeps launch.thinking ("low") instead of pulling modelThinkingLevels["max"].
    const sameReceipt = json(await run(nullId, { model: carbon }));
    const sameId = text(sameReceipt["id"]);
    const sameLaunch = launchAt(base, sameId, owner);
    assert.equal(sameLaunch.thinking, "low");
    assert.equal(sameReceipt["diagnostics"], undefined);
    await output(sameId);
    assert.equal(actor(base, rootLaunch)?.token, firstActor.token);

    // 4. Different model with configured modelThinkingLevels uses xhigh, replaces actor, and warns on cache miss.
    // Hold launcher process.json publication until the new child publishes ready.json to guard against late clobbering.
    const { value: neonReceipt, heldToken } = await holdProcessPublicationUntilReady(
      t,
      path.join(base, rootId),
      async () => json(await run(sameId, { model: neon })),
    );
    const neonId = text(neonReceipt["id"]);
    const neonLaunch = launchAt(base, neonId, owner);
    assert.equal(neonLaunch.provider, "google");
    assert.equal(neonLaunch.model, "gemini-4-neon");
    assert.equal(neonLaunch.thinking, "xhigh");
    assert.equal(launchAt(base, sameId, owner).model, "gemini-4-carbon");
    assert.ok(
      Array.isArray(neonReceipt["diagnostics"]) &&
        neonReceipt["diagnostics"].some(
          (item) =>
            typeof item === "string" && /Switching model .* may invalidate prompt cache/.test(item),
        ),
    );
    await output(neonId);
    const secondActor = actor(base, neonLaunch);
    assert.ok(secondActor);
    assert.notEqual(secondActor.token, firstActor.token);
    assert.equal(secondActor.token, heldToken);
    assert.equal(inspectActorClaim(base, neonLaunch).process?.model?.id, "gemini-4-neon");

    // 5. Different model without modelThinkingLevels falls back to previous run's thinking ("xhigh").
    const otherReceipt = json(await run(neonId, { model: other }));
    const otherId = text(otherReceipt["id"]);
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
      const suffixId = text(suffixReceipt["id"]);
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
      const astraId = text(astraReceipt["id"]);
      const astraLaunch = launchAt(base, astraId, owner);
      assert.equal(astraLaunch.persistent, true);
      assert.equal((await output(astraId))["persistent"], true);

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
      const resetId = text(resetReceipt["id"]);
      const resetLaunch = launchAt(base, resetId, owner);
      assert.equal(resetLaunch.model, "gemini-4-neon");
      assert.equal(resetLaunch.thinking, "high");
      assert.equal(resetLaunch.persistent, false);
      assert.equal((await output(resetId))["persistent"], false);
      assert.equal(list(base).length, beforeReset.length + 1);

      // Returning to Astra with omitted persistent resets persistent: false, which triggers hosted deadline guard.
      await assert.rejects(run(resetId, { model: astra }), /persistent: true.*context: "fresh"/);
      const backToAstra = json(await run(resetId, { model: astra, persistent: true }));
      const backId = text(backToAstra["id"]);
      assert.equal(launchAt(base, backId, owner).persistent, true);
      assert.equal((await output(backId))["persistent"], true);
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

async function holdProcessPublicationUntilReady<T>(
  t: TestContext,
  conversationDir: string,
  action: () => Promise<T>,
): Promise<{ value: T; heldToken: string }> {
  const claimPath = path.join(conversationDir, "actor.lock", "claim.json");
  const processFile = path.join(conversationDir, "actor.lock", "process.json");
  const readyPath = path.join(conversationDir, "ready.json");
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let heldToken: string | undefined;
  const wait = (destination: fs.PathLike) => {
    if (String(destination) !== processFile || heldToken !== undefined) {
      return;
    }
    const deadline = Date.now() + 15_000;
    for (;;) {
      const claim = read(claimPath, processSchema);
      const ready = read(readyPath, readySchema);
      if (claim !== undefined && ready?.token === claim.token) {
        heldToken = claim.token;
        return;
      }
      assert.ok(Date.now() < deadline, `timed out waiting for ready.json in ${conversationDir}`);
      Atomics.wait(pause, 0, 0, 10);
    }
  };
  const origLink = fs.linkSync;
  const origRename = fs.renameSync;
  t.mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike) => {
    wait(target);
    origLink(existing, target);
  });
  t.mock.method(fs, "renameSync", (source: fs.PathLike, target: fs.PathLike) => {
    wait(target);
    origRename(source, target);
  });
  syncBuiltinESMExports();
  try {
    const value = await action();
    assert.ok(
      heldToken !== undefined,
      "launcher reached process.json publication after ready.json",
    );
    return { value, heldToken };
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}
