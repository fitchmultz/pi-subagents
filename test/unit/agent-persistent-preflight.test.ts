import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { assertContinuationMode, prepareHeadlessLaunch } from "../../src/agent/launch.ts";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { hasHostedDeadline } from "../../src/agent/persistent.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { renderInspection, renderInventory } from "../../src/agent/view.ts";
import { text, textAt } from "../support/assertions.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { astra, hostError, installProvider } from "../support/agent-persistent-provider.ts";

nodeTest(
  "cold fixed continuation screens journal bytes before loading Pi or parsing entries",
  async () => {
    const base = fs.mkdtempSync(path.join(text(process.env["HOME"]), "deadline-"));
    const file = path.join(base, "child.jsonl");
    const launch = usageLaunch(file);
    // A selected SDK with no entry cannot run a probe or parse the journal.
    launch.sdk = path.join(base, "unavailable-sdk");
    fs.mkdirSync(launch.sdk);
    write(path.join(launch.sdk, "package.json"), { name: "@earendil-works/pi-coding-agent" });
    const prefix = JSON.stringify({ type: "session", id: launch.sessionId }) + "\n";
    fs.writeFileSync(
      file,
      prefix +
        JSON.stringify({
          type: "message",
          message: {
            role: "toolResult",
            content: [{ type: "image", data: "A".repeat(1024 * 1024) }],
          },
        }) +
        "\n",
    );
    await assertContinuationMode(base, launch);

    fs.appendFileSync(
      file,
      '{"type":"message","message":{"role":"assistant","providerThinkingLevel":"high"}}\n',
    );
    await assertContinuationMode(base, launch);

    // A marker straddling the read boundary still requires the isolated verifier.
    for (const marker of [
      '"persistentDeadline"',
      '"reasoning_deadline"',
      '"providerThinkingLevel":"persistent"',
      '"hostedPersistentModels"',
    ]) {
      fs.writeFileSync(file, prefix.padEnd(65536 - Math.floor(marker.length / 2), " ") + marker);
      await assert.rejects(assertContinuationMode(base, launch), /unavailable-sdk/);
    }
  },
);

nodeTest(
  "hosts without persistentHistory recognize hosted replies and retained model windows",
  () => {
    const reply = fauxAssistantMessage("Hosted");
    const { provider, api, model } = reply;
    const selected = { provider, api, id: model };
    const system = {
      role: "system" as const,
      content: "",
      timestamp: 0,
      hostedPersistentModels: [{ provider, api, model }],
    };
    const deadline = { deadline: "2030-01-01T00:00:00Z", reason: "activated" as const };
    const item = { ...deadline, type: "reasoning_deadline" as const, id: "deadline" };
    const replay = {
      ...reply,
      openaiResponsesReplay: {
        contentLength: reply.content.length,
        timingItems: [{ beforeContentIndex: 0, item }],
      },
    };
    const persistent = { ...reply, providerThinkingLevel: "persistent" };
    const activated = { ...reply, persistentDeadline: deadline };
    for (const message of [system, persistent, activated, replay]) {
      assert.equal(hasHostedDeadline({}, selected, [message]), true);
      assert.equal(hasHostedDeadline({}, { ...selected, api: "other" }, [message]), false);
    }
    assert.equal(
      hasHostedDeadline({}, selected, [{ ...reply, providerThinkingLevel: "high" }]),
      false,
    );
    assert.equal(
      hasHostedDeadline({}, selected, [{ ...persistent, stopReason: "aborted" }]),
      false,
    );
  },
);

nodeTest("persistent inventory and inspection stop the clock at settlement", async () => {
  const base = fs.mkdtempSync(path.join(text(process.env["HOME"]), "elapsed-"));
  const launch = {
    ...usageLaunch(path.join(base, "child.jsonl")),
    createdAt: 1000,
    persistent: true,
  };
  const result = { id: launch.id, owner: launch.owner, status: "completed" };
  const file = path.join(base, launch.id, "result.json");
  write(file, { ...result, endedAt: 1000 + 125 * 60_000 });
  const inventory = await renderInventory(base, [launch], undefined, {});
  assert.match(textAt(inventory.content), /persistent · 2h 5m elapsed/);
  assert.match(textAt(renderInspection(base, launch).content), /persistent · 2h 5m elapsed/);
  write(file, { ...result, endedAt: 1000 + 120 * 60_000 });
  assert.match(textAt(renderInspection(base, launch).content), /persistent · 2h elapsed/);
  write(file, { ...result, endedAt: 999 });
  assert.doesNotMatch(textAt(renderInspection(base, launch).content), /persistent · .* elapsed/);
});

nodeTest("headless delegation uses native suffixes over per-model effort", async () => {
  const cwd = fs.mkdtempSync(path.join(text(process.env["HOME"]), "model-effort-"));
  const agentDir = path.join(cwd, "agent");
  installProvider(agentDir);
  write(path.join(agentDir, "settings.json"), {
    defaultThinkingLevel: "medium",
    modelThinkingLevels: { [astra]: "high" },
  });
  const prepare = (model: string) =>
    prepareHeadlessLaunch({
      base: cwd,
      owner: "agy",
      agentDir,
      executionCwd: cwd,
      input: { prompt: "Check", model },
    });
  assert.equal((await prepare(astra)).thinking, "high");
  if (typeof (await loadSDK(packageRoot())).resolveModelReference === "function") {
    assert.equal((await prepare(`${astra}:medium`)).thinking, "medium");
  } else {
    await assert.rejects(prepare(`${astra}:medium`), /This host supports literal IDs only/u);
  }
});

nodeTest("a bare starting claim defers persistent preflight to the target model", async () => {
  const base = fs.mkdtempSync(path.join(text(process.env["HOME"]), "starting-"));
  const agentDir = path.join(base, "agent");
  installProvider(agentDir);
  const launch = await prepareHeadlessLaunch({
    base,
    owner: "parent",
    agentDir,
    executionCwd: base,
    input: { prompt: "Check", model: astra },
  });
  const dir = path.join(base, launch.rootId);
  write(path.join(dir, "ready.json"), { token: "previous" });
  write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: "starting" });
  const check = assertContinuationMode(base, { ...launch, persistent: true });
  if (typeof Reflect.get(AgentSession.prototype, "setPersistent") === "function") {
    await check;
  } else {
    await assert.rejects(check, { message: hostError });
  }
});
