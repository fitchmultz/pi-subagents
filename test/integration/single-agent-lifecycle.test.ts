import { test as nodeTest } from "node:test";
import { nativeRoot, run, cleanup } from "../support/single-agent-runtime.ts";

for (const phase of [
  "receipt",
  "receipt-sessionless",
  "model-selection",
  "thinking-selection",
  "thinking-clamping",
  "thinking",
  "continuation",
  "lineage",
  "accounting-lf",
  "receipt-mutation",
  "generation",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    const root = await nativeRoot("sa-native-");
    try {
      run(root, phase);
    } finally {
      await cleanup(root);
    }
  });
}
