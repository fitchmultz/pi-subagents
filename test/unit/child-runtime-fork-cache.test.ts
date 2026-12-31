import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
  readToolExposureSetting,
  runChildScenario,
} from "../support/child-runtime-request-fixture.ts";
import { GEMINI_PRESERVING_PROVIDERS } from "../support/child-runtime-request-provider.ts";

nodeDescribe("child-runtime fork prompt-cache preservation", () => {
  nodeIt("keeps matching Codemode declarations without appending their hints again", async (t) => {
    const { parentRequest, childRequests } = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "CODEMODE_FORK_TURN",
      codemode: "on",
      reviseParentAsk: true,
      structuredAsk: true,
    });
    const firstChild = childRequests[0];
    assert.ok(parentRequest !== undefined && firstChild !== undefined);
    assert.ok(
      parentRequest.declared.includes("codemode") && firstChild.declared.includes("codemode"),
    );
    const parentTools = parentRequest.systemMessages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
    const childTools = firstChild.systemMessages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
    const delta = childTools.slice(parentTools.length);
    for (const name of ["notes", "delegate", "agent_runs", "ask_question"]) {
      const parentDeclaration = parentTools.findLast((tool) => tool.name === name);
      const declaration = childTools.findLast((tool) => tool.name === name);
      assert.ok(parentDeclaration !== undefined && declaration !== undefined);
      const hint = /\n\nCodemode(?:: | returns )/gu;
      const parentHints = [...parentDeclaration.description.matchAll(hint)].length;
      const childHints = [...declaration.description.matchAll(hint)].length;
      if (name === "ask_question") {
        assert.equal(childHints, 1, "structured ask_question must have exactly one Codemode hint");
      } else {
        assert.equal(childHints, parentHints, `${name} must not append another Codemode hint`);
        assert.ok(childHints <= 1, `${name} must have at most one Codemode hint`);
      }
      assert.equal(declaration.description, parentDeclaration.description);
      assert.deepEqual(
        delta.filter((tool) => tool.name === name),
        [],
        `${name} must retain its parent declaration`,
      );
    }
  });

  nodeIt("advertises and executes the child project's schema for a same-name tool", async (t) => {
    const { parentRequest, childRequests, toolResults } = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_PROJECT_TOOL",
      differentProject: true,
    });
    assert.ok(parentRequest !== undefined);
    assert.equal(parentRequest.projectProbeInput, "parentInput");
    const firstChild = childRequests[0];
    assert.ok(firstChild !== undefined);
    const result = toolResults.find(({ toolCallId }) => toolCallId === "tc-project");
    assert.equal(result?.isError, false, JSON.stringify(result?.content));
    assert.equal(firstChild.projectProbeInput, "childInput");
    assert.deepEqual(result.content, [{ type: "text", text: "childInput:tested" }]);
    assert.ok(
      firstChild.systemMessages
        .slice(parentRequest.systemMessages.length)
        .flatMap(({ toolsAdded }) => toolsAdded ?? [])
        .some(({ name }) => name === "project_probe"),
      "the child redeclares the conflicting inherited tool",
    );
  });

  for (const { provider } of GEMINI_PRESERVING_PROVIDERS) {
    nodeIt(`preserves and guards parent tools on a ${provider} fork`, async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider,
        model: "gemini-4-neon",
        prompt: "TRY_DELEGATE_AND_RUNS",
      });
      const parentRequest = result.parentRequest;
      const firstRequest = result.childRequests[0];
      assert.ok(parentRequest !== undefined && firstRequest !== undefined);
      const expectedDeclared = result.hostExposes
        ? parentRequest.declared.filter((name) => name !== "hidden_probe")
        : parentRequest.declared;
      assert.deepEqual(firstRequest.declared, expectedDeclared);
      assert.equal(firstRequest.declared.includes("delegate"), true);
      assert.equal(firstRequest.declared.includes("agent_runs"), true);
      assert.equal(firstRequest.declared.includes("ask_question"), true);
      assert.equal(firstRequest.declared.includes("exposure_probe"), true);

      const laterSystems = firstRequest.systemMessages.slice(1);
      for (const sys of laterSystems) {
        assert.deepEqual(sys.toolsAdded ?? [], []);
        const removedNames = (sys.toolsRemoved ?? []).map((tool) => tool.name);
        assert.deepEqual(removedNames, result.hostExposes ? ["hidden_probe"] : []);
      }

      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }

      const delegateResult = result.toolResults.find((m) => m.toolName === "delegate");
      const runsResult = result.toolResults.find((m) => m.toolName === "agent_runs");
      const askResult = result.toolResults.find((m) => m.toolName === "ask_question");
      assert.ok(
        delegateResult !== undefined && runsResult !== undefined && askResult !== undefined,
      );
      assert.equal(delegateResult.isError, true);
      assert.equal(runsResult.isError, true);
      assert.equal(askResult.isError, true);
      assert.match(
        JSON.stringify(delegateResult.content),
        /Only (?:a main session|main sessions) may delegate/u,
      );
      assert.match(
        JSON.stringify(runsResult.content),
        /Only (?:a main session|main sessions) may delegate/u,
      );
      assert.match(JSON.stringify(askResult.content), /ask_question/u);
    });
  }
  nodeIt(
    "removes guarded tools on a Gemini Interactions fork only when the host reports native tool changes",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-google-interactions",
        model: "gemini-4-neon",
        prompt: "GEMINI_INTERACTIONS_FORK_TURN",
      });
      const { parentRequest, childRequests } = result;
      const firstRequest = childRequests[0];
      assert.ok(parentRequest !== undefined && firstRequest !== undefined);
      assert.ok(parentRequest.declared.includes("delegate"));
      assert.ok(parentRequest.declared.includes("agent_runs"));

      // Official Pi lacks getMidConvoToolSupport and only supports stateless Ultra Interactions,
      // so NON_MID_CONVO_TOOL_APIS preserves the parent's cached tool prefix even when compat flags are set.
      // Updated Fitch Pi reports "changes" via getMidConvoToolSupport and removes guarded tools natively.
      const removesTools = parentRequest.nativeToolSupport === "changes";
      assert.equal(firstRequest.declared.includes("delegate"), !removesTools);
      assert.equal(firstRequest.declared.includes("agent_runs"), !removesTools);
      assert.equal(firstRequest.declared.includes("ask_question"), !removesTools);
      const removed = firstRequest.systemMessages
        .slice(1)
        .flatMap((message) => message.toolsRemoved ?? [])
        .map((tool) => tool.name)
        .filter((name) => name === "delegate" || name === "agent_runs" || name === "ask_question")
        .sort();
      assert.deepEqual(removed, removesTools ? ["agent_runs", "ask_question", "delegate"] : []);
      if (removesTools && result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );
  nodeIt(
    "keeps forked children on mid-convo-tool-capable models hiding delegate/agent_runs and applying subagents.toolExposure",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-anthropic",
        model: "claude-mid-convo",
        prompt: "CLAUDE_FORK_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );

  nodeIt(
    "preserves parent tools, including a revised ask_question, on additions-only forks",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-responses-additions",
        model: "gpt-additions-only",
        prompt: "TRY_DELEGATE_AND_RUNS",
        reviseParentAsk: true,
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), true);
      assert.equal(firstRequest.declared.includes("agent_runs"), true);
      assert.equal(
        result.parentRequest?.systemMessages
          .slice(1)
          .flatMap((message) => message.toolsAdded ?? [])
          .some((tool) => tool.name === "ask_question"),
        true,
        "the parent revised ask_question after its first turn",
      );
      assert.equal(firstRequest.askDeclaration?.description, "Ask a revised question");
      const delegateResult = result.toolResults.find((m) => m.toolName === "delegate");
      assert.equal(delegateResult?.isError, true);
    },
  );

  nodeIt("replays and blocks ask_question when only the parent registered it", async (t) => {
    const result = await runChildScenario(t, {
      context: "fork",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_DELEGATE_AND_RUNS",
      askExposureMode: "parent-only",
      codemode: "on",
    });
    const firstChild = result.childRequests[0];
    const parentAsk = result.parentRequest?.askDeclaration;
    assert.ok(firstChild !== undefined && parentAsk !== undefined);
    assert.deepEqual(firstChild.askDeclaration, parentAsk);
    assert.equal(
      firstChild.systemMessages
        .slice(1)
        .some(
          ({ toolsAdded, toolsRemoved }) =>
            toolsAdded?.some(({ name }) => name === "ask_question") === true ||
            toolsRemoved?.some(({ name }) => name === "ask_question") === true,
        ),
      false,
    );
    const askResult = result.toolResults.find((message) => message.toolName === "ask_question");
    assert.equal(askResult?.isError, true);
    assert.match(JSON.stringify(askResult.content), /run headless without a user dialog UI/u);
  });

  nodeIt(
    "keeps forked children on OpenAI Responses models with supportsAdditionalTools hiding delegate/agent_runs",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-responses-changes",
        model: "gpt-6.2-changes",
        prompt: "RESPONSES_CHANGES_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      assert.equal(firstRequest.declared.includes("ask_question"), false);
    },
  );

  nodeIt(
    "hides ask_question on fresh children and mid-convo-capable forks even when ask-question registers direct in headless children",
    async (t) => {
      const fresh = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_ALWAYS_DIRECT_ASK",
        askExposureMode: "always-direct",
      });
      assert.equal(fresh.childRequests[0]?.declared.includes("ask_question"), false);

      const claudeFork = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-anthropic",
        model: "claude-mid-convo",
        prompt: "CLAUDE_FORK_ALWAYS_DIRECT_ASK",
        askExposureMode: "always-direct",
      });
      assert.equal(claudeFork.parentRequest?.declared.includes("ask_question"), true);
      assert.equal(claudeFork.childRequests[0]?.declared.includes("ask_question"), false);
    },
  );

  nodeIt(
    "does not add ask_question to a non-mid-convo fork when a headless parent never declared it",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fork",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "HEADLESS_PARENT_FORK",
        parentHasUI: false,
      });
      const firstChild = result.childRequests[0];
      assert.ok(firstChild !== undefined);
      assert.equal(result.parentRequest?.declared.includes("ask_question"), false);
      assert.equal(firstChild.declared.includes("ask_question"), false);
      for (const sys of firstChild.systemMessages.slice(1)) {
        assert.deepEqual(sys.toolsAdded ?? [], []);
      }
    },
  );
  for (const provider of ["fork-cache-google-generative-ai", "fork-cache-google-vertex"] as const) {
    nodeIt(
      `orders GenerateContent/Vertex tool declarations by API for ${provider} forks`,
      async (t) => {
        const result = await runChildScenario(t, {
          context: "fork",
          provider,
          model: "gemini-4-neon",
          prompt: "TRY_DELEGATE_AND_RUNS",
          askExposureMode: "parent-only",
        });
        const parentRequest = result.parentRequest;
        const firstChild = result.childRequests[0];
        assert.ok(parentRequest !== undefined && firstChild !== undefined);
        const shared = parentRequest.declared.filter((name) => firstChild.declared.includes(name));
        const extras = firstChild.declared.filter((name) => !parentRequest.declared.includes(name));
        assert.ok(shared.includes("ask_question"));
        assert.deepEqual(firstChild.declared, [...shared, ...extras]);
      },
    );
  }
});
