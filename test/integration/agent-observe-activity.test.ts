import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { spy } from "sinon";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { until } from "../support/agent-observe-integration.ts";
import { createObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined } from "../support/assertions.ts";

for (const compactView of [undefined, true, "hybrid", false] as const) {
  await test(`native /agents shows the expected activity timeline for compactView=${String(compactView)}`, async (t) => {
    let childFile: string | undefined;
    const projections = spy(fs, "createReadStream");
    syncBuiltinESMExports();
    t.after(() => {
      projections.restore();
      syncBuiltinESMExports();
    });
    const session = await createObserveTuiSession(t, {
      prefix: "timeline-",
      providerName: "timeline-fixture",
      observerMode: "manual",
      settingsJson: compactView === undefined ? {} : { compactView },
      prepare: ({ root, base, owner }) => {
        const id = "timeline-child";
        const dir = path.join(base, id);
        fs.mkdirSync(dir, { recursive: true });
        const child = SessionManager.create(root, dir);
        childFile = child.getSessionFile();
        assertDefined(childFile);
        write(path.join(dir, "launch.json"), {
          ...usageLaunch(childFile),
          id,
          rootId: id,
          name: id,
          owner,
          sessionId: child.getSessionId(),
        });
        write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: "timeline" });
        child.appendMessage({ role: "user", content: "SYNTHETIC_ASSIGNMENT", timestamp: 1 });
        for (const [index, name] of ["bash", "find"].entries()) {
          const call = `tool-${index}`;
          const args =
            index === 0
              ? { command: `printf SHELL_ARGUMENT ${"piece ".repeat(24)}SHELL_END` }
              : { pattern: "scan.fixture", path: "target-folder" };
          child.appendMessage(
            fauxAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: call,
                  name,
                  arguments: args,
                },
              ],
              { stopReason: "toolUse" },
            ),
          );
          child.appendMessage({
            role: "toolResult",
            toolCallId: call,
            toolName: name,
            content: [{ type: "text", text: index === 0 ? "SHELL_OUTPUT" : "FAILED_OUTPUT" }],
            isError: index === 1,
            timestamp: 2 + index,
          });
        }
        child.appendMessage(
          fauxAssistantMessage(`VISIBLE_UPDATE\n\n${"wrapped 雪 word ".repeat(8)}VISIBLE_ANSWER`),
        );
      },
    });
    const { terminal, shown } = session;
    const screen = session.screen();
    const waitFor = (label: string) =>
      until(
        () => {
          screen.renderNow();
          return shown().includes(label);
        },
        label,
        shown,
        3000,
      );
    const done = session.sendCommand("/agents timeline-child");
    await waitFor("VISIBLE_ANSWER");
    assert.match(shown(), /VISIBLE_UPDATE/);
    if (compactView === false) {
      await waitFor("SHELL_END");
      await waitFor("FAILED_OUTPUT");
      assert.doesNotMatch(shown(), /Activity · 2 calls/);
    } else {
      const header = `${compactView === "hybrid" ? "▾" : "▸"} Activity · 2 calls · 1 failed`;
      await waitFor(header);
      assert.doesNotMatch(shown(), /SHELL_END|SHELL_OUTPUT|FAILED_OUTPUT/);
      if (compactView !== "hybrid") {
        assert.doesNotMatch(shown(), /SHELL_ARGUMENT|target-folder/);
      }
      assert.equal(
        projections.getCalls().filter((call) => call.args[0] === childFile).length,
        2,
        "only the assignment and answer pages were projected",
      );
      if (compactView !== "hybrid") {
        terminal.send("\r");
        await waitFor("▾ Activity");
      }
      await waitFor("▸ bash");
      await waitFor("▸ find");
      assert.match(shown(), /▸ bash printf SHELL_ARGUMENT/);
      assert.match(shown(), /▸ find target-folder · failed/);
      assert.doesNotMatch(shown(), /SHELL_END|SHELL_OUTPUT|FAILED_OUTPUT/);
      assert.equal(projections.getCalls().filter((call) => call.args[0] === childFile).length, 2);
      const row = session.lines().findIndex((line) => line.includes("▸ find"));
      assert.ok(row >= 0);
      const col = visibleWidth(session.lines()[row]?.split("▸ find")[0] ?? "") + 1;
      screen.setCopyOnSelect(false);
      terminal.send(`\x1b[<0;${col};${row + 1}M`);
      terminal.send(`\x1b[<32;${col + 5};${row + 1}M`);
      terminal.send(`\x1b[<0;${col + 5};${row + 1}m`);
      assert.equal(screen.hasActiveSelection(), true, "drag selects text without opening tool");
      assert.doesNotMatch(shown(), /FAILED_OUTPUT/);
      screen.resetTextSelection();
      terminal.send("\x1b[B");
      terminal.send("\r");
      await waitFor("SHELL_END");
      await waitFor("SHELL_OUTPUT");
      assert.match(shown(), /VISIBLE_ANSWER/);
      terminal.send("\x0f");
      await waitFor("▸ bash");
      terminal.click(screen, "▸ find");
      await waitFor("FAILED_OUTPUT");
      terminal.send("\x0f");
      await waitFor("▸ find");
      assert.doesNotMatch(shown(), /SHELL_OUTPUT|FAILED_OUTPUT/);
      terminal.click(screen, "▾ Activity");
      await waitFor("▸ Activity");
      assert.doesNotMatch(shown(), /SHELL_OUTPUT/);
    }
    terminal.send("\x1b");
    await done;
  });
}
