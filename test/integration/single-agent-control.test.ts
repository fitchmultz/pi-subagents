import { test as nodeTest } from "node:test";
import { runNativePhase } from "../support/single-agent-runtime.ts";

for (const phase of [
  "cancellation",
  "stop-before-admission",
  "delegate-cancel-after-preparation",
  "attachment-refusal",
  "extension-handle-exit",
  "dispose",
  "parallel-cold-continue",
  "generation",
  "late-guidance",
  "launch-burst",
  "launch-pre-spawn",
  "launch-preparation-failure",
  "launch-preparation-fork-failure",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}
