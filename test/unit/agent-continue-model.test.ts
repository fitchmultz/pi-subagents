import "../support/isolated-home.ts";
import assert from "node:assert/strict";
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
import { processSchema, readySchema } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { actor, inspectActorClaim } from "../../src/agent/process.ts";
import { launchAt, list, ownerDirectory, read, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, record, text, textAt } from "../support/assertions.ts";
import { until } from "../support/single-agent-runtime.ts";
import { installMultiModelProvider } from "../support/agent-continue-model-provider.ts";

const carbon = "google/gemini-4-carbon";
const neon = "google/gemini-4-neon";
const other = "google/gemini-4-other";
const astra = "chatgpt-rotate/gpt-6.3-astra";
const supportsPersistent =
  typeof Reflect.get(AgentSession.prototype, "setPersistent") === "function";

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
      return json(fs.readFileSync(path.join(base, id, "output.txt"), "utf8"));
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
