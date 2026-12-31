import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  dead,
  nativeFixture,
  runNativePhase,
  seed,
  until,
} from "../support/single-agent-runtime.ts";

for (const phase of ["park-shells", "park-idle-siblings"]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 75000 }, async () => {
    await runNativePhase(phase, 65000);
  });
}

nodeTest(
  "single-agent native parking keeps parent-death shutdown while its native save is blocked",
  { timeout: 60000 },
  async () => {
    await using fixture = await nativeFixture();
    const { root, run } = fixture;
    run("park-orphan", true);
    const saved = seed(root);
    await until(() => dead(saved.childPid), "parking actor exits after its parent dies");
    const dir = join(root, "agent/sessions/agent-runs", saved.sessionId, saved.runId);
    assert.equal(existsSync(join(dir, "parked.json")), false);
    assert.ok(
      readdirSync(dir).some((name) => name.endsWith(".jsonl")),
      "journal kept",
    );
  },
);
