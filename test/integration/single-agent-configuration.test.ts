import { test as nodeTest } from "node:test";
import { nativeRoot, run, cleanup } from "../support/single-agent-runtime.ts";

for (const phase of [
  "custom-bash",
  "bash-before-registration",
  "trust",
  "cwd-invalid-missing-resolver",
  "cwd-invalid-missing-setter",
  "cwd-invalid-wrong-owner",
  "cwd-invalid-wrong-directory",
  "cwd-invalid-error",
  "cwd-continue-override",
  "delegate-read-only",
  "inventory",
  "command-polling",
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
