import { test as nodeTest } from "node:test";
import { runNativePhase } from "../support/single-agent-runtime.ts";

for (const phase of [
  "thinking",
  "continuation",
  "lineage",
  "accounting-lf",
  "inventory",
  "command-polling",
  "dropped-hints",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}
