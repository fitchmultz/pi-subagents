import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
import { isRecord } from "../../src/shared/unknown.ts";

/** @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi */
export default function observeRunLifecycle(pi) {
  const root = process.env["SINGLE_AGENT_TEST_ROOT"];
  if (root === undefined) {
    throw new Error("The lifecycle fixture requires an isolated root.");
  }
  const file = path.join(root, "run-lifecycle.jsonl");
  const record = (/** @type {unknown} */ value) =>
    fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
  pi.events.on("pi-subagents:run-lifecycle", () => {
    throw new Error("Synthetic lifecycle observer failure");
  });
  pi.events.on("pi-subagents:run-lifecycle", record);
  pi.on("session_start", (_event, ctx) => {
    record({ native: "session_start", sessionId: ctx.sessionManager.getSessionId() });
    pi.events.on("pi-subagents:run-lifecycle", (event) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (
        isRecord(event) &&
        event["kind"] === "resume" &&
        sessionFile !== undefined &&
        fs.existsSync(path.join(path.dirname(sessionFile), "waiting.json"))
      ) {
        fs.writeFileSync(path.join(root, "stale-background-wait"), "");
      }
      const fault = path.join(root, "fail-run-journal-boundary");
      if (isRecord(event) && event["kind"] === "bind" && fs.existsSync(fault)) {
        fs.unlinkSync(fault);
        // Fail the actual child's first journal snapshot after acquisition, before any prompt.
        mock.method(
          ctx.sessionManager,
          "getEntries",
          () => {
            throw new Error("Synthetic journal boundary failure");
          },
          { times: 1 },
        );
      }
    });
  });
  pi.on("agent_start", () => record({ native: "agent_start" }));
  pi.on("input", (event) => {
    if (event.text === "LIFECYCLE_HANDLED_INPUT") {
      record({ native: "input_handled" });
      return { action: "handled" };
    }
    return;
  });
}
