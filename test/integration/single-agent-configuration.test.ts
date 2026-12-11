import { test as nodeTest } from "node:test";
import { runNativePhase } from "../support/single-agent-runtime.ts";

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
    await runNativePhase(phase);
  });
}
