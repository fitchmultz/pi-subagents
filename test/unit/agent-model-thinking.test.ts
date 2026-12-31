import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Launch } from "../../src/agent/contracts.ts";
import { prepareLaunch, type LaunchContext } from "../../src/agent/launch.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeTest(
  "delegation uses the active level for the same model and target settings for a different model",
  async (t) => {
    const root = testDirectory(t, "model-thinking-");
    const cwd = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const base = path.join(agentDir, "sessions", "agent-runs", "owner");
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

    const launchFor = (
      input: { model?: string; thinking?: Launch["thinking"] },
      modelThinkingLevel?: (provider: string, id: string) => Launch["thinking"] | undefined,
    ) =>
      prepareLaunch({
        input: { prompt: "check", ...input },
        context,
        base,
        owner: "owner",
        agentDir,
        thinking: "high",
        ...(modelThinkingLevel === undefined ? {} : { modelThinkingLevel }),
        executionCwd: cwd,
      });

    const cases: ReadonlyArray<
      [{ model?: string; thinking?: Launch["thinking"] }, Launch["thinking"]]
    > = [
      [{ model: "test-anth/claude-opus-5-5" }, "xhigh"],
      [{ model: "test-goog/gemini-4-carbon" }, "medium"],
      [{ model: "test-oai/gpt-unset" }, "high"],
      [{ model: "test-anth/claude-opus-5-5", thinking: "low" }, "low"],
      [{}, "high"],
      [{ model: "test-oai/gpt-6.3-astra" }, "high"],
    ];
    for (const [input, expected] of cases) {
      assert.equal((await launchFor(input)).thinking, expected, JSON.stringify(input));
    }

    const { pi, dispose } = await createNativeSessionFixture({
      cwd,
      agentDir: root,
      settings: { modelThinkingLevels: { "test-anth/claude-opus-5-5": "low" } },
    });
    deferCleanup(t, dispose);
    const lookup = (provider: string, id: string) =>
      pi.getSettings().modelThinkingLevels?.[`${provider}/${id}`];
    assert.equal((await launchFor({}, () => "low")).thinking, "high");
    assert.equal((await launchFor({ model: "test-anth/claude-opus-5-5" }, lookup)).thinking, "low");
  },
);
