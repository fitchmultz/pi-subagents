import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { loadSDK } from "../../src/agent/host.ts";
import { sdk, nativeRoot, run, cleanup } from "../support/single-agent-runtime.ts";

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
      const root = await nativeRoot("sa-background-");
      try {
        run(root, phase);
        if (hasBackgroundWork) {
          assert.equal(fs.existsSync(path.join(root, "background-work-unsupported")), false);
        }
      } finally {
        await cleanup(root);
      }
    },
  );
}
for (const phase of [
  "tool-exposure-unset",
  "tool-exposure-deferred",
  "tool-exposure-precedence",
  "tool-exposure-project",
  "park-exposure",
]) {
  nodeTest(`single-agent native ${phase}`, { timeout: 60000 }, async () => {
    const root = await nativeRoot("sa-exposure-");
    try {
      run(root, phase);
      if (fs.existsSync(path.join(root, "tool-exposure-unsupported"))) {
        assert.notEqual(
          process.env["PI_COMPAT_HOST"],
          "fork",
          "the qualified fork has the toolExposure setting",
        );
      }
    } finally {
      await cleanup(root);
    }
  });
}
