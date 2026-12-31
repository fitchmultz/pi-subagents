import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
  readToolExposureSetting,
  runChildScenario,
} from "../support/child-runtime-request-fixture.ts";

nodeDescribe("child runtime tool behavior", () => {
  nodeIt(
    "honors a disabled tool-search builtin even when defaultTools names its tool",
    async (t) => {
      const { childRequests } = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_TURN",
        disableToolSearch: true,
      });
      const first = childRequests[0];
      assert.ok(first !== undefined && first.declared.includes("read"));
      assert.ok(!first.declared.includes("tool_search"));
    },
  );

  nodeIt("keeps direct tools callable through scripts in codemode-only children", async (t) => {
    const { childRequests, toolResults } = await runChildScenario(t, {
      context: "fresh",
      provider: "fork-cache-google-generative-ai",
      model: "gemini-4-neon",
      prompt: "TRY_CODEMODE",
      codemode: "only",
    });
    const first = childRequests[0];
    assert.ok(first !== undefined && first.declared.includes("codemode"));
    assert.ok(!first.declared.includes("read"));
    const script = toolResults.find((result) => result.toolName === "codemode");
    assert.ok(script !== undefined && !script.isError);
    assert.match(JSON.stringify(script.content), /CHILD_SCRIPT_READ/u);
  });
  nodeIt(
    "keeps fresh children hiding delegate/agent_runs and applying subagents.toolExposure",
    async (t) => {
      const result = await runChildScenario(t, {
        context: "fresh",
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "FRESH_TURN",
      });
      const firstRequest = result.childRequests[0];
      assert.ok(firstRequest !== undefined, "expected Turn 1 provider request");
      assert.ok(firstRequest.declared.includes("tool_search"));
      assert.ok(firstRequest.declared.includes("read"));
      assert.equal(firstRequest.declared.includes("delegate"), false);
      assert.equal(firstRequest.declared.includes("agent_runs"), false);
      if (result.hostExposes) {
        assert.equal(readToolExposureSetting(result.settingsManager, "exposure_probe"), "deferred");
        assert.equal(readToolExposureSetting(result.settingsManager, "hidden_probe"), "hidden");
        assert.equal(firstRequest.declared.includes("exposure_probe"), false);
        assert.equal(firstRequest.declared.includes("hidden_probe"), false);
      }
    },
  );

  for (const context of ["fresh", "fork"] as const) {
    nodeIt(`loads the host's built-in change_dir once in a ${context} child`, async (t) => {
      const result = await runChildScenario(t, {
        context,
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "CHANGE_DIR",
      });
      assert.deepEqual(
        result.cwdOwners,
        result.hasBuiltinCwd ? ["builtin:change-working-dir"] : [],
      );
      const call = result.toolResults.find((message) => message.toolName === "change_dir");
      if (result.hasBuiltinCwd) {
        assert.equal(call?.isError, false);
        assert.deepEqual(call.details, { cwd: fs.realpathSync(result.root) });
      } else {
        assert.equal(call, undefined);
      }
    });
    nodeIt(`allows only notes list/read/search in readOnly ${context} children`, async (t) => {
      const result = await runChildScenario(t, {
        context,
        provider: "fork-cache-google-generative-ai",
        model: "gemini-4-neon",
        prompt: "TRY_NOTES_READONLY",
        readOnly: true,
      });
      const notesResults = result.toolResults.filter((m) => m.toolName === "notes");
      assert.equal(notesResults.length, 6);
      const byId = new Map(notesResults.map((m) => [m.toolCallId, m]));
      assert.equal(byId.get("tc-notes-list")?.isError, false);
      assert.equal(byId.get("tc-notes-read")?.isError, false);
      assert.equal(byId.get("tc-notes-search")?.isError, false);
      assert.equal(byId.get("tc-notes-write")?.isError, true);
      assert.equal(byId.get("tc-notes-append")?.isError, true);
      assert.equal(byId.get("tc-notes-delete")?.isError, true);
      assert.match(JSON.stringify(byId.get("tc-notes-delete")?.content), /readOnly: true.*notes/u);
      assert.match(JSON.stringify(byId.get("tc-notes-write")?.content), /readOnly: true.*notes/u);
      assert.match(JSON.stringify(byId.get("tc-notes-append")?.content), /readOnly: true.*notes/u);
    });
  }
});
