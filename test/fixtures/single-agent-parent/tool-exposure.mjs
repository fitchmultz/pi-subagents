import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/**
 * The child's settings files per phase, and whether its first request declares the probe tool
 * on a host with the `toolExposure` setting. `subagents.toolExposure` holds entries for
 * children only; they go on top of the child's own `toolExposure`.
 * @type {Record<string, { user: object, project: object, declared: boolean }>}
 */
export const exposureCases = {
  "tool-exposure-unset": { user: {}, project: {}, declared: true },
  "tool-exposure-deferred": {
    user: { subagents: { toolExposure: { exposure_probe: "deferred" } } },
    project: {},
    declared: false,
  },
  "tool-exposure-precedence": {
    user: {
      toolExposure: { exposure_probe: "deferred" },
      subagents: { toolExposure: { exposure_probe: "direct" } },
    },
    project: {},
    declared: true,
  },
  // Both patterns match only the probe; the project file's pattern matches first.
  "tool-exposure-project": {
    user: { subagents: { toolExposure: { "exposure_*": "direct" } } },
    project: { subagents: { toolExposure: { "exposure_p*": "deferred" } } },
    declared: false,
  },
  "park-exposure": {
    user: { subagents: { toolExposure: { exposure_probe: "deferred" } } },
    project: {},
    declared: false,
  },
};

/**
 * The requests of a child that was asked to call the probe tool. Where its settings defer the
 * tool, the first request does not declare it, a tool_search load declares it and nothing
 * else, and the same child then calls it. A host without the `toolExposure` setting ignores
 * the key: every request declares the tool.
 * @param {Pick<Fixture, "sdk" | "requests" | "root">} fixture
 * @param {boolean} declared
 */
export function probeCalled({ sdk, requests, root }, declared) {
  const hostExposes =
    typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") === "function";
  if (!hostExposes) {
    fs.writeFileSync(path.join(root, "tool-exposure-unsupported"), "");
  }
  const sent = requests().filter((request) => request.prompt === "EXPOSURE_PROBE");
  const [first = [], second = []] = sent.map((request) => request.declared ?? []);
  assert.deepEqual(
    sent.map((request) => request.declared?.includes("exposure_probe")),
    declared || !hostExposes ? [true, true] : [false, true, true],
  );
  assert.equal(first.includes("tool_search"), true);
  if (!first.includes("exposure_probe")) {
    assert.deepEqual(second.toSorted(), [...first, "exposure_probe"].toSorted());
  }
  assert.match(JSON.stringify(sent.at(-1)?.context), /EXPOSURE_PROBE_CALLED/);
}
