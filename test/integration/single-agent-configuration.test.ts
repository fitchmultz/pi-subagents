import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { loadSDK } from "../../src/agent/host.ts";
import { nativeFixture, runNativePhase, sdk } from "../support/single-agent-runtime.ts";

for (const phase of [
  "trust",
  "cwd-invalid-missing-resolver",
  "cwd-invalid-missing-setter",
  "cwd-invalid-wrong-directory",
  "cwd-invalid-error",
  "cwd-continue-override",
  "delegate-read-only",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}

const hasToolExposure =
  typeof Reflect.get((await loadSDK(sdk)).SettingsManager.prototype, "getToolExposure") ===
  "function";
if (process.env["PI_COMPAT_HOST"] === "fork") {
  assert.ok(hasToolExposure, "the qualified fork has the toolExposure setting");
}

// The deferred case also proves that an older host ignores the unsupported setting.
const toolExposurePhases = [
  "tool-exposure-deferred",
  ...(hasToolExposure
    ? ["tool-exposure-unset", "tool-exposure-precedence", "tool-exposure-project"]
    : []),
  "park-exposure",
];
for (const phase of toolExposurePhases) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await using fixture = await nativeFixture();
    fixture.run(phase);
    if (hasToolExposure) {
      assert.equal(existsSync(join(fixture.root, "tool-exposure-unsupported")), false);
    }
  });
}
