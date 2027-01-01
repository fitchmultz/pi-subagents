import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import {
  dead,
  nativeFixture,
  runNativePhase,
  seed,
  until,
} from "../support/single-agent-runtime.ts";

for (const phase of [
  "receipt",
  "receipt-sessionless",
  "receipt-mutation",
  "queue-drop-sessionless",
  "queue-drop-two",
  // Both enqueue two completions, but only the first mode exposes both on the next turn.
  "queue-retain",
  "queue-retain-one",
  "queue-steer",
  "queue-busy-boundary",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}

const crashEvidenceValidator = compile(
  obj(
    { entries: arr(obj({ type: str(), customType: opt(str()) }, { open: true })) },
    { open: true },
  ),
);

for (const crash of [undefined, "before", "after"]) {
  nodeTest(
    `single-agent cold stopped-result recovery ${crash === undefined ? "after orderly parent exit" : `after SIGKILL ${crash} native append`}`,
    { timeout: 90000 },
    async () => {
      await using fixture = await nativeFixture();
      const { root, run } = fixture;
      run("seed");
      const saved = seed(root);
      const result = path.join(
        root,
        "agent/sessions/agent-runs",
        saved.sessionId,
        saved.runId,
        "result.json",
      );
      await until(
        () => fs.existsSync(result) && dead(saved.childPid),
        "parent exit stops the child and retains its canonical result",
      );
      if (crash !== undefined) {
        run(`crash-${crash}`, true);
        const evidence: unknown = JSON.parse(
          fs.readFileSync(path.join(root, `crash-${crash}.json`), "utf8"),
        );
        assertValid(crashEvidenceValidator, evidence);
        assert.equal(
          evidence.entries.filter(
            (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
          ).length,
          crash === "after" ? 1 : 0,
        );
      }
      run("resume");
      if (crash === "after") {
        run("foreign");
        run("fork-owner");
      }
      if (crash === undefined) {
        // Reopen after the recovery parent itself first writes the receipt.
        run("reopen");
        run("cold-continue");
      }
    },
  );
}
