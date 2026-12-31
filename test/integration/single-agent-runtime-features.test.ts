import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { loadSDK } from "../../src/agent/host.ts";
import { nativeFixture, runNativePhase, sdk } from "../support/single-agent-runtime.ts";

const host = await loadSDK(sdk);
const hasBackgroundWork =
  typeof host.createBackgroundCommandExtension === "function" &&
  typeof Reflect.get(host.AgentSession.prototype, "getBackgroundWork") === "function";
if (process.env["PI_COMPAT_HOST"] === "fork") {
  assert.ok(hasBackgroundWork, "the qualified fork lists a session's background work");
}

for (const phase of [
  "background-job",
  "background-script",
  "background-guidance",
  "background-stop",
]) {
  nodeTest(
    `single-agent native ${phase}`,
    {
      timeout: 60000,
      skip:
        !hasBackgroundWork &&
        phase !== "background-job" &&
        "the selected host cannot list a session's background work",
    },
    async () => {
      await using fixture = await nativeFixture();
      fixture.run(phase);
      if (hasBackgroundWork) {
        assert.equal(fs.existsSync(path.join(fixture.root, "background-work-unsupported")), false);
      }
    },
  );
}
for (const phase of ["model-selection", "thinking-selection", "thinking-clamping"]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    await runNativePhase(phase);
  });
}
