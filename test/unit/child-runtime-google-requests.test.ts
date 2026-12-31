import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { runChildScenario } from "../support/child-runtime-request-fixture.ts";

const guarded = ["delegate", "agent_runs", "ask_question"];

for (const scenario of [
  {
    name: "live fallback to Interactions",
    mode: "between-runs",
    prompt: "TRY_DELEGATE_AND_RUNS",
    fallbackFirst: true,
  },
  { name: "fallback during a tool call", mode: "during-tool", prompt: "SWITCH_DURING_TOOL" },
  {
    name: "fallback after wake without the parent journal",
    mode: "parked",
    prompt: "PARKED_ON_INTERACTIONS",
  },
  {
    name: "legacy fallback after wake with a truncated parent journal",
    mode: "parked",
    prompt: "PARKED_ON_INTERACTIONS",
    legacy: true,
  },
] as const) {
  nodeTest(`routes guarded declarations across Google APIs: ${scenario.name}`, async (t) => {
    const sdk = await loadSDK(packageRoot());
    if (sdk.resolveRequestModel === undefined) {
      t.skip("This Pi host does not support Google request API selection");
      return;
    }
    const fallbackFirst = "fallbackFirst" in scenario;
    const legacy = "legacy" in scenario;
    const { parentRequest, parentRemovalRequest, childRequests, afterGoogleSwitch, toolResults } =
      await runChildScenario(t, {
        context: "fork",
        provider: "google",
        model: "gemini-4-neon",
        prompt: scenario.prompt,
        switchGoogleApi: scenario.mode,
        askExposureMode: "parent-only",
        reviseParentAsk: !fallbackFirst && !legacy,
        legacyFork: legacy,
        codemode: "on",
      });
    const [first, second] = childRequests;
    const switched = scenario.mode === "during-tool" ? second : afterGoogleSwitch;
    const fallback = fallbackFirst ? first : switched;
    const interactions = fallbackFirst ? switched : first;
    assert.ok(
      parentRequest?.askDeclaration !== undefined &&
        fallback !== undefined &&
        interactions !== undefined,
    );
    assert.equal(interactions.api, "google-interactions");
    assert.equal(fallback.api, "google-generative-ai");
    for (const name of guarded) {
      assert.ok(parentRequest.declared.includes(name));
      assert.ok(!interactions.declared.includes(name), `${name} must be hidden on Interactions`);
      assert.equal(fallback.declared.includes(name), !legacy, name);
      assert.equal(
        toolResults.find(({ toolName }) => toolName === name)?.isError,
        true,
        `${name} remains blocked`,
      );
    }
    if (legacy) {
      assert.ok(parentRemovalRequest !== undefined);
      assert.equal(parentRemovalRequest.askDeclaration, undefined);
      return;
    }
    assert.deepEqual(fallback.askDeclaration, parentRequest.askDeclaration);
    if (!fallbackFirst) {
      const shared = parentRequest.declared.filter((name) => fallback.declared.includes(name));
      const extras = fallback.declared.filter((name) => !parentRequest.declared.includes(name));
      assert.ok(shared.includes("fork_order_anchor"));
      assert.ok(shared.indexOf("delegate") < shared.indexOf("fork_order_anchor"));
      assert.deepEqual(
        extras.filter((name) => name.startsWith("child_extra_")),
        ["child_extra_first", "child_extra_second"],
      );
      assert.deepEqual(fallback.declared, [...shared, ...extras]);
    }
  });
}
