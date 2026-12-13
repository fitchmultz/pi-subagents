import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { launchAt, list, ownerDirectory } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { json, text, textAt } from "../support/assertions.ts";
import { until } from "../support/single-agent-runtime.ts";

const astra = "chatgpt-rotate/gpt-6.3-astra";
const hostError = "persistent: true requires Fitch Pi persistent mode support on the active host.";

// Both processes load the same offline provider. Return what reached streamSimple,
// independently of the launch receipt and the worker's native session snapshot.
function installProvider(agentDir: string): void {
  const dir = path.join(agentDir, "extensions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "responses.js"),
    `
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, createProvider, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  for (const [provider, api, id] of [
    ["google", "google-interactions", "gemini-4-carbon"],
    ["chatgpt-rotate", "openai-codex-responses", "gpt-6.3-astra"],
  ]) {
    const core = createFauxCore({ provider, api, models: [{ id, reasoning: true }] });
    core.setResponses(Array(12).fill(async (context, options) => {
      if (provider === "google") return fauxAssistantMessage("Received");
      if (fs.existsSync("hold")) {
        fs.writeFileSync("request", "started");
        while (fs.existsSync("hold")) await delay(10, undefined, { signal: options.signal });
      }
      const tools = getCurrentTools(context.messages.filter(m => m.role === "system"));
      return fauxAssistantMessage(JSON.stringify({
        persistent: options.persistent === true,
        thinking: options.reasoning,
        clock: tools.some(t => t.name === "clock"),
      }));
    }));
    pi.registerProvider(createProvider({
      id: provider,
      auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
      models: core.models.map(model => provider === "google" ? model :
        { ...model, compat: { supportsPersistentMode: true } }),
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }));
  }
}
`,
  );
}

nodeTest(
  "persistent delegation validates before launch and drives native child requests across continuations",
  async (t) => {
    const agentDir = getPiAgentDir();
    const cwd = text(process.env.HOME);
    installProvider(agentDir);
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { extensionFactories: [agents] },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const model = services.modelRuntime.getModel("google", "gemini-4-carbon");
    const child = services.modelRuntime.getModel("chatgpt-rotate", "gpt-6.3-astra");
    assert.ok(model && child);
    const sessionManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      model,
      thinkingLevel: "high",
    });
    const hold = path.join(cwd, "hold");
    t.after(async () => {
      fs.rmSync(hold, { force: true });
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    });
    await session.bindExtensions({ mode: "print" });
    const owner = sessionManager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    const call = async (name: string, args: object) => {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool);
      return textAt((await tool.execute("test", args)).content);
    };
    const delegate = (args: object) => call("delegate", { prompt: "Start", ...args });
    const run = (id: string, args: object) =>
      call("agent_runs", { action: "continue", id, prompt: "Continue", ...args });
    const conflict =
      'persistent: true cannot be combined with thinking (received "high"); omit thinking so persistent mode manages reasoning.';
    await assert.rejects(delegate({ persistent: true, thinking: "high" }), { message: conflict });
    await assert.rejects(delegate({ persistent: true, model: `${astra}:high` }), {
      message: conflict,
    });
    await assert.rejects(
      call("agent_runs", { action: "list", persistent: false }),
      /only supported with action: "continue"/,
    );
    const setPersistent: unknown = Reflect.get(session, "setPersistent");
    if (typeof setPersistent !== "function") {
      await assert.rejects(delegate({ persistent: true }), { message: hostError });
      await assert.rejects(delegate({ model: astra, persistent: true }), { message: hostError });
      assert.deepEqual(list(base), []);
      return;
    }
    await assert.rejects(
      delegate({ persistent: true }),
      /google\/gemini-4-carbon does not support persistent mode.*chatgpt-rotate/,
    );
    assert.deepEqual(list(base), []);

    fs.writeFileSync(hold, "");
    const receipt = json(await delegate({ model: astra, persistent: true }));
    const id = text(receipt.id);
    assert.equal(receipt.persistent, true);
    assert.equal(receipt.thinking, undefined);
    const settled = (key: string) => fs.existsSync(path.join(base, key, "result.json"));
    const inspect = (key: string) => call("agent_runs", { action: "inspect", id: key });
    const result = async (key: string) => {
      await until(() => settled(key), "child publishes its canonical result");
      const status = await inspect(key);
      assert.match(status, /: completed;/, status);
      return json(fs.readFileSync(path.join(base, key, "output.txt"), "utf8"));
    };
    await until(
      () => fs.existsSync(path.join(cwd, "request")) || settled(id),
      "child reaches the provider",
    );
    assert.match(await inspect(id), /persistent · \d+s elapsed/);
    assert.match(await call("agent_runs", { action: "list" }), /persistent · \d+s elapsed/);
    await assert.rejects(run(id, { persistent: false }), /Cannot change persistent while steering/);
    assert.equal(json(await run(id, {})).receipt, "guidance");
    fs.unlinkSync(hold);
    assert.deepEqual(await result(id), { persistent: true, clock: true });

    await assert.rejects(run(id, { thinking: "high", persistent: true }), { message: conflict });
    await assert.rejects(run(id, { thinking: "high" }), /pass persistent: false/);
    assert.deepEqual(list(base), [id]);
    const continued = json(await run(id, {}));
    assert.equal(continued.persistent, true);
    const successor = text(continued.id);
    assert.equal(launchAt(base, successor, owner).persistent, true);
    assert.deepEqual(await result(successor), { persistent: true, clock: true });
    const fixed = json(await run(id, { persistent: false, thinking: "low" }));
    assert.equal(fixed.thinking, "low");
    assert.deepEqual(await result(text(fixed.id)), {
      persistent: false,
      thinking: "low",
      clock: false,
    });
    assert.equal(launchAt(base, id, owner).persistent, true);
    const enabled = json(await run(id, { persistent: true }));
    assert.deepEqual(await result(text(enabled.id)), { persistent: true, clock: true });
    // Moving to another project forces a cold worker to restore the same journal.
    const other = path.join(cwd, "reopen");
    fs.mkdirSync(other);
    const cold = json(await run(id, { cwd: other }));
    assert.equal(cold.sessionId, receipt.sessionId);
    assert.equal(cold.persistent, true);
    assert.deepEqual(await result(text(cold.id)), { persistent: true, clock: true });
    const restored = json(await run(id, { persistent: false }));
    assert.deepEqual(await result(text(restored.id)), {
      persistent: false,
      thinking: "low",
      clock: false,
    });

    await session.waitForIdle();
    await session.setModel(child);
    session.setThinkingLevel("low");
    Reflect.apply(setPersistent, session, [true]);
    const fork = json(await delegate({ context: "fork" }));
    assert.deepEqual(await result(text(fork.id)), {
      persistent: false,
      thinking: "low",
      clock: false,
    });
    assert.equal(Reflect.get(session, "persistent"), true);
  },
);
