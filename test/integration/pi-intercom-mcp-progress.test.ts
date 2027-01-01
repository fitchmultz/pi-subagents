import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { MCP_TOOL_TIMEOUT_MS } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  isolatedAgent,
  runClaudeHook,
  startStdioMcp,
} from "../support/external-harness-fixtures.ts";
import { at, createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import { connectPeer } from "../support/native-intercom-replay-tools.ts";
import { waitFor } from "../support/native-readiness.ts";

const { root } = await createNativeIntercomReplay();

async function reader(t: TestContext, id: string, answer: string, blocked = false) {
  const peer = await connectPeer(t, root, { name: id }, id);
  const ids: string[] = [];
  let holding = blocked;
  function answerRequest(requestId: string): void {
    peer.respondLast(requestId, {
      session: { id, cwd: root, model: "fixture" },
      entryId: id,
      text: answer,
      offset: 0,
      totalLength: answer.length,
    });
  }
  peer.on("last_request", ({ requestId }: { readonly requestId: string }) => {
    if (holding) {
      ids.push(requestId);
    } else {
      answerRequest(requestId);
    }
  });
  return {
    pending: () => ids.length,
    release() {
      holding = false;
      for (const requestId of ids.splice(0)) {
        answerRequest(requestId);
      }
    },
  };
}

nodeTest(
  "stdio reports only opted-in MCP history progress while a broker reader is held",
  async (t) => {
    isolatedAgent(t);
    const hub = new ExternalHarnessHub({
      autoShutdownOnIdle: false,
      // Have the actual hub write a budget frame ahead of any progress frames.
      config: { ...loadConfig(), listTimeoutMs: MCP_TOOL_TIMEOUT_MS },
    });
    assert.ok((await hub.start()) !== null);
    deferCleanup(t, () => hub.close());
    const sessionId = "11111111-aaaa-4bbb-8ccc-222222222222";
    await runClaudeHook({ hook_event_name: "SessionStart", session_id: sessionId, cwd: root });
    const mcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: sessionId,
      CLAUDE_PROJECT_DIR: root,
    });
    const slow = await reader(t, "progress-slow", "Slow reply.", true);
    const middle = await reader(t, "progress-middle", "Middle reply.", true);
    await reader(t, "progress-fast", "Fast reply.\nRest of the fast page.");
    const to = ["progress-slow", "progress-middle", "progress-fast"];
    let final: Readonly<Record<string, unknown>> | undefined;
    const batch = mcp
      .tool("intercom", { action: "last", to, exact: true }, { progressToken: 0 })
      .then((response) => {
        final = response;
        return response;
      });
    const first = {
      action: "last",
      to: ["progress-slow", "progress-fast"],
      exact: true,
      firstReply: true,
    };
    const opted = mcp.tool("intercom", first, { progressToken: "first-ready" });
    const plain = mcp.tool("intercom", first);
    const progress = () =>
      mcp.notifications.map((message) => {
        assert.equal(message["jsonrpc"], "2.0");
        assert.equal(message["method"], "notifications/progress");
        return record(message["params"]);
      });
    const allProgress = () => progress().filter(({ progressToken }) => progressToken === 0);
    try {
      await waitFor(
        () => slow.pending() === 3 && middle.pending() === 1 && allProgress().length === 1,
        "one stdio reply with both of this request's other readers still blocked",
        2_000,
      );
      assert.equal(final, undefined);
      const early = await Promise.all([opted, plain]);
      for (const response of early) {
        const rows = records(at(response, "result", "structuredContent", "results"));
        assert.deepEqual(
          rows.map(({ to: target }) => target),
          first.to,
        );
        assert.equal(at(rows[0], "details", "skipped"), true);
        assert.equal(at(rows[1], "details", "text"), "Fast reply.\nRest of the fast page.");
      }
      assert.match(
        text(allProgress()[0]?.["message"]),
        /1 finished, 2 waiting[\s\S]*Fast reply\.$/u,
      );
      const earlyProgress = progress().filter(
        ({ progressToken }) => progressToken === "first-ready",
      );
      assert.deepEqual(
        earlyProgress.map((update) => update["progress"]),
        [1],
      );
      assert.match(
        text(earlyProgress[0]?.["message"]),
        /1 finished, 1 waiting[\s\S]*Fast reply\.$/u,
      );
      middle.release();
      await waitFor(
        () => allProgress().length === 2,
        "a second stdio reply before opening the slow reader",
      );
      assert.equal(final, undefined);
      const second = text(allProgress()[1]?.["message"]);
      assert.match(second, /2 finished, 1 waiting[\s\S]*Middle reply\.$/u);
      assert.doesNotMatch(second, /Fast reply|progress-slow/u);
    } finally {
      middle.release();
      slow.release();
      await Promise.all([batch, opted, plain]);
    }
    const rows = records(at(final, "result", "structuredContent", "results"));
    assert.deepEqual(
      rows.map(({ to: target }) => target),
      to,
    );
    assert.deepEqual(
      rows.map((row) => at(row, "details", "text")),
      ["Slow reply.", "Middle reply.", "Fast reply.\nRest of the fast page."],
    );
    await mcp.call("ping");
    assert.deepEqual(
      allProgress().map((update) => update["progress"]),
      [1, 2],
    );
    assert.equal(
      progress().length,
      3,
      "no notifications for the nonopted request or after completion",
    );
  },
);
