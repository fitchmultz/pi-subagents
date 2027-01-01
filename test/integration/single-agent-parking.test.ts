import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { loadSDK } from "../../src/agent/host.ts";
import { runNativePhase, sdk } from "../support/single-agent-runtime.ts";

const canPark = typeof (await loadSDK(sdk)).writeWorkingSession === "function";
if (process.env["PI_COMPAT_HOST"] === "fork") {
  assert.ok(canPark, "the qualified fork saves working sessions");
}

for (const phase of [
  "park",
  ...(canPark ? ["park-pruned", "park-sdk-outcome", "park-failed"] : []),
  ...(canPark && process.platform !== "win32" ? ["park-stop"] : []),
  "park-wake-outcome",
  "park-command",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 75000 }, async () => {
    // On hosts without working sessions, exercise the resident fallback once through
    // the selected SDK symlink, retaining the no-spurious-wake assertion.
    const fixture = !canPark && phase === "park" ? "park-sdk-outcome" : phase;
    const stderr = await runNativePhase(fixture, 65000);
    if (fixture === "park-wake-outcome" || fixture === "park-sdk-outcome") {
      assert.doesNotMatch(
        stderr,
        /Agent wake:/,
        "background wake failures do not print into the parent",
      );
    }
  });
}
