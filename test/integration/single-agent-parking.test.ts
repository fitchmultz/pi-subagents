import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { nativeRoot, run, cleanup } from "../support/single-agent-runtime.ts";

for (const phase of [
  "park",
  "park-pruned",
  "park-wake-outcome",
  "park-sdk-outcome",
  "park-shells",
  "park-failed",
  "park-command",
  "dropped-hints",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    const root = await nativeRoot("sa-native-");
    try {
      const stderr = run(root, phase);
      if (phase === "park-wake-outcome" || phase === "park-sdk-outcome") {
        assert.doesNotMatch(
          stderr,
          /Agent wake:/,
          "background wake failures do not print into the parent",
        );
      }
    } finally {
      await cleanup(root);
    }
  });
}
