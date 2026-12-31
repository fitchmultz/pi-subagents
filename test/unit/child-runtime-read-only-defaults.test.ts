import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { read } from "../../src/agent/storage.ts";
import {
  EDIT_SCHEMA_TOOLS,
  EXTENSION_EDIT_TOOLS,
  SUPPRESSED_FILE,
  openChild,
  readDeclared,
  suppressedSchema,
} from "../support/child-runtime-read-only.ts";
import { reopenWithSettings } from "../support/child-runtime-settings-reopen.ts";

const withoutPatch = ["edit", "replace_text", "write", "write_files"];
const editorNames = new Set<string>(EDIT_SCHEMA_TOOLS);

for (const scenario of [
  {
    name: "mixed modifiers",
    tools: ["-apply_patch", "+write_files"],
    optIn: ["write_files"],
    expected: withoutPatch,
  },
  { name: "empty list", tools: [], expected: EXTENSION_EDIT_TOOLS },
  { name: "malformed string", tools: "read,bash", expected: EXTENSION_EDIT_TOOLS },
  { name: "malformed list", tools: [null], expected: EXTENSION_EDIT_TOOLS },
  {
    name: "explicit native list",
    tools: ["read", "bash", "edit", "write"],
    expected: EDIT_SCHEMA_TOOLS,
  },
  {
    name: "explicit opt-in editor",
    tools: ["read", "write_files"],
    optIn: ["write_files"],
    expected: EXTENSION_EDIT_TOOLS,
  },
  {
    name: "explicit opt-in followed by exclusion",
    tools: ["read", "write_files", "-write_files"],
    optIn: ["write_files"],
    expected: ["apply_patch", "replace_text"],
  },
] as const) {
  nodeTest(`fresh read-only child restores the configured editors: ${scenario.name}`, async (t) => {
    const child = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: "optIn" in scenario ? scenario.optIn : undefined,
      settings: { defaultTools: scenario.tools },
    });
    const marker = path.join(child.root, SUPPRESSED_FILE);
    await child.session.prompt("read-only");
    if (scenario.name === "mixed modifiers") {
      assert.deepEqual(read(marker, suppressedSchema), {
        tools: withoutPatch,
        inactive: ["apply_patch"],
      });
    }
    child.setReadOnly(false);
    await child.session.prompt("promoted");
    const turns = readDeclared(child.logFile).map((turn) =>
      turn.filter((name) => editorNames.has(name)).sort(),
    );
    assert.deepEqual(turns, [[], [...scenario.expected].sort()]);
    assert.equal(fs.existsSync(marker), false);
  });
}

for (const scenario of [
  { name: "hot extension exclusion", mode: "hot", tools: ["-apply_patch"], expected: withoutPatch },
  {
    name: "reopened extension exclusion",
    mode: "journal",
    tools: ["-apply_patch"],
    expected: withoutPatch,
  },
  {
    name: "hot native exclusions",
    mode: "hot",
    tools: ["-edit", "-write"],
    expected: EXTENSION_EDIT_TOOLS,
  },
] as const) {
  nodeTest(`promotion honors settings changed after suppression: ${scenario.name}`, async (t) => {
    const first = await openChild(t, { readOnly: true });
    await first.session.prompt("read-only before the settings change");
    const marker = path.join(first.root, SUPPRESSED_FILE);
    assert.deepEqual(read(marker, suppressedSchema), { tools: ["apply_patch", ...withoutPatch] });
    const settings = { defaultTools: [...scenario.tools] };
    let child = first;
    if (scenario.mode === "hot") {
      first.session.settingsManager.applyOverrides(settings);
      first.setReadOnly(false);
    } else {
      child = await openChild(t, { ...first, readOnly: false, settings });
    }
    await child.session.prompt("promoted after the settings change");
    const turns = readDeclared(child.logFile).map((turn) =>
      turn.filter((name) => editorNames.has(name)).sort(),
    );
    assert.deepEqual(turns, [[], [...scenario.expected].sort()]);
    assert.equal(fs.existsSync(marker), false);
  });
}

for (const scenario of [
  { tool: "apply_patch", mode: "hot", restore: true },
  { tool: "apply_patch", mode: "journal", restore: true },
  { tool: "apply_patch", mode: "parked", restore: true },
  { tool: "edit", mode: "hot", restore: false },
  { tool: "edit", mode: "hot", restore: true },
  { tool: "edit", mode: "journal", restore: true },
] as const) {
  nodeTest(
    `manually disabled ${scenario.tool} ${scenario.restore ? "honors opt-in" : "stays off"} on ${scenario.mode} promotion`,
    async (t) => {
      const first = await openChild(t, { readOnly: false });
      first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== scenario.tool));
      await first.session.prompt("writable with the tool manually disabled");
      first.setReadOnly(true);
      await first.session.prompt("demoted");
      const marker = path.join(first.root, SUPPRESSED_FILE);
      const meta = read(marker, suppressedSchema);
      assert.equal(meta?.inactive?.includes(scenario.tool), true);
      const settings = { defaultTools: [`+${scenario.tool}`] };
      let child = first;
      if (scenario.mode === "hot") {
        if (scenario.restore) {
          first.session.settingsManager.applyOverrides(settings);
        }
        first.setReadOnly(false);
      } else if (scenario.mode === "parked") {
        child = await reopenWithSettings(t, first, false, settings);
      } else {
        child = await openChild(t, { ...first, readOnly: false, settings });
      }
      await child.session.prompt("promoted");
      const turns = readDeclared(child.logFile);
      assert.deepEqual(
        turns.map((turn) => turn.includes(scenario.tool)),
        [false, false, scenario.restore],
      );
      assert.deepEqual(
        turns.map((turn) => turn.includes("write")),
        [true, false, true],
      );
      assert.equal(fs.existsSync(marker), false);
    },
  );
}

for (const mode of ["hot", "parked"] as const) {
  nodeTest(`a read-only reopen with +apply_patch restores it on ${mode} promotion`, async (t) => {
    const first = await openChild(t, {
      readOnly: true,
      settings: { defaultTools: ["-apply_patch"] },
    });
    const marker = path.join(first.root, SUPPRESSED_FILE);
    await first.session.prompt("read-only with -apply_patch");
    const initial = read(marker, suppressedSchema);
    assert.ok(initial !== undefined);
    assert.equal(initial.inactive?.includes("apply_patch"), true);
    assert.notEqual(initial.inactiveOverrides?.includes("apply_patch"), true);

    const settings = { defaultTools: ["+apply_patch"] };
    const second = await reopenWithSettings(t, first, true, settings);
    await second.session.prompt("reopened read-only with +apply_patch");
    const reopened = read(marker, suppressedSchema);
    assert.ok(reopened !== undefined);
    assert.notEqual(reopened.inactiveOverrides?.includes("apply_patch"), true);
    let child = second;
    if (mode === "hot") {
      second.setReadOnly(false);
    } else {
      child = await reopenWithSettings(t, second, false, settings);
    }
    await child.session.prompt("promoted");
    assert.deepEqual(
      readDeclared(first.logFile).map((turn) => turn.includes("apply_patch")),
      [false, false, true],
    );
  });
}

nodeTest("direct opt-in restores editors excluded by settings or defaultActive", async (t) => {
  const child = await openChild(t, {
    readOnly: false,
    settings: { defaultTools: ["-edit", "-apply_patch"] },
    defaultActiveFalse: ["write_files"],
  });
  if (typeof Reflect.get(child.sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
    // Official Pi does not apply negative defaultTools modifiers to extension tools during registration.
    child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "apply_patch"));
  }
  const tools = ["edit", "apply_patch", "write_files"];
  await child.session.prompt("writable with excluded editors");
  child.setReadOnly(true);
  await child.session.prompt("demoted");
  const meta = read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema);
  assert.ok(meta !== undefined);
  assert.ok(!tools.some((name) => meta.inactiveOverrides?.includes(name) === true));
  child.session.settingsManager.applyOverrides({ defaultTools: tools.map((name) => `+${name}`) });
  child.setReadOnly(false);
  await child.session.prompt("promoted with all three editors opted in");
  for (const name of tools) {
    assert.deepEqual(
      readDeclared(child.logFile).map((turn) => turn.includes(name)),
      [false, false, true],
      name,
    );
  }
});
