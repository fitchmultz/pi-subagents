import { test as nodeTest } from "node:test";
import { nativeRoot, run, cleanup } from "../support/single-agent-runtime.ts";

for (const phase of [
  "queue-drop",
  "queue-drop-sessionless",
  "queue-drop-two",
  "queue-retain",
  "queue-steer",
  "queue-retain-one",
  "cancellation",
  "stop-before-admission",
  "delegate-cancel-after-preparation",
  "attachment-refusal",
  "extension-handle-exit",
  "dispose",
  "parallel-cold-continue",
  "late-guidance",
  "launch-pre-spawn",
  "launch-preparation-failure",
  "launch-preparation-fork-failure",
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
