import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { read } from "../../src/agent/storage.ts";
import {
  EDIT_SCHEMA_TOOLS,
  EXTENSION_EDIT_TOOLS,
  NATIVE_EDIT_TOOLS,
  SUPPRESSED_FILE,
  openChild,
  park,
  readDeclared,
  suppressedSchema,
} from "../support/child-runtime-read-only.ts";
import { reopenWithSettings } from "../support/child-runtime-settings-reopen.ts";

async function searchToolText(
  session: Awaited<ReturnType<typeof openChild>>["session"],
  id: string,
  query: string,
): Promise<string> {
  const toolSearch = session.agent.state.tools.find((tool) => tool.name === "tool_search");
  assert.ok(toolSearch !== undefined, "expected tool_search active");
  const result = await toolSearch.execute(id, { query });
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

nodeTest(
  "configured deferred and codemode exposures on Fitch Pi are never activated directly on promotion",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }
    const child = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: { replace_text: "deferred", write_files: "codemode" },
      },
    });
    await child.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "write"],
    });
    child.setReadOnly(false);
    await child.session.prompt("turn 2 promoted writable");
    assert.equal(fs.existsSync(path.join(child.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(child.logFile);
    assert.equal(turns.length, 2);
    const [turn0, turn1] = turns;
    assert.ok(turn0 && turn1);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(turn0.includes(tool), false, `readOnly must omit ${tool}`);
    }
    assert.equal(turn1.includes("apply_patch"), true);
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
    assert.equal(
      turn1.includes("replace_text"),
      false,
      "deferred tool must not be declared directly",
    );
    assert.equal(
      turn1.includes("write_files"),
      false,
      "codemode tool must not be declared directly",
    );
  },
);

nodeTest(
  "deferred native editors stay hidden from tool_search while read-only and loaded deferred tools survive hot demote/promote",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }

    // (a) Fresh read-only child with deferred native and extension editors cannot discover them via tool_search.
    const fresh = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: {
          edit: "deferred",
          write: "deferred",
          replace_text: "deferred",
          write_files: "codemode",
        },
      },
    });
    await fresh.session.prompt("turn 1 read-only");
    for (const toolName of ["edit", "write", "replace_text", "write_files", "apply_patch"]) {
      const info = fresh.pi.getAllTools().find((tool) => tool.name === toolName);
      assert.equal(info?.exposure, "hidden", `${toolName} must be hidden while read-only`);
    }
    for (const query of ["edit", "write", "replace_text", "write_files"]) {
      const textContent = await searchToolText(fresh.session, `ro-${query}`, query);
      assert.ok(
        textContent === "No matching tools found." ||
          textContent.includes("is not available in this session; tool_search cannot load it."),
        `tool_search(${query}) must not discover read-only hidden editors; got ${textContent}`,
      );
      assert.equal(
        fresh.pi.getActiveTools().includes(query),
        false,
        `tool_search(${query}) must not activate read-only hidden editor`,
      );
    }
    fresh.setReadOnly(false);
    await fresh.session.prompt("turn 2 promoted writable");
    const freshTurns = readDeclared(fresh.logFile);
    assert.equal(freshTurns.length, 2);
    for (const toolName of ["edit", "write", "replace_text", "write_files"]) {
      assert.equal(freshTurns[0]?.includes(toolName), false);
      assert.equal(
        freshTurns[1]?.includes(toolName),
        false,
        `unloaded ${toolName} must stay unloaded after promotion`,
      );
    }
    assert.equal(
      fresh.pi.getAllTools().find((tool) => tool.name === "write")?.exposure,
      "deferred",
    );
    const foundWriteText = await searchToolText(fresh.session, "rw-write", "write");
    assert.equal(
      foundWriteText.includes("write"),
      true,
      `tool_search(write) must rediscover write after promotion; got ${foundWriteText}`,
    );

    // (b) Already-loaded deferred native and extension editors survive hot demote -> promote.
    const roundTrip = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+tool_search"],
        toolExposure: {
          write: "deferred",
          replace_text: "deferred",
          write_files: "codemode",
        },
      },
    });
    const beforeActive = roundTrip.pi.getActiveTools();
    roundTrip.pi.setActiveTools([...new Set([...beforeActive, "write", "replace_text"])]);
    await roundTrip.session.prompt("turn 1 writable with loaded deferred tools");
    roundTrip.setReadOnly(true);
    await roundTrip.session.prompt("turn 2 hot demoted read-only");
    const suppressed = read(path.join(roundTrip.root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(suppressed !== undefined);
    assert.equal(suppressed.tools.includes("write"), true);
    assert.equal(suppressed.tools.includes("replace_text"), true);
    assert.equal(suppressed.tools.includes("write_files"), false);
    roundTrip.setReadOnly(false);
    await roundTrip.session.prompt("turn 3 hot promoted writable");
    const [turn0, turn1, turn2] = readDeclared(roundTrip.logFile);
    assert.ok(turn0 !== undefined && turn1 !== undefined && turn2 !== undefined);
    assert.equal(turn0.includes("write"), true);
    assert.equal(turn0.includes("replace_text"), true);
    assert.equal(turn1.includes("write"), false);
    assert.equal(turn1.includes("replace_text"), false);
    assert.equal(
      turn2.includes("write"),
      true,
      "loaded deferred native tool write must be restored after hot promotion",
    );
    assert.equal(
      turn2.includes("replace_text"),
      true,
      "loaded deferred extension tool replace_text must be restored after hot promotion",
    );
    assert.equal(
      turn2.includes("write_files"),
      false,
      "unloaded codemode tool write_files must remain unloaded after hot promotion",
    );
  },
);

nodeTest("project modifiers over global empty defaultTools keep native editors off", async (t) => {
  const sdk = await loadSDK(packageRoot());
  if (typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
    t.skip("official Pi does not support layered empty defaultTools");
    return;
  }

  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "pi-ro-layered-"));
  t.after(() => root.remove());
  const project = path.join(root.path, "cwd", ".pi");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, "settings.json"),
    JSON.stringify({ defaultTools: ["+tool_search"] }),
  );
  const child = await openChild(t, {
    root: root.path,
    readOnly: true,
    settings: { defaultTools: [] },
  });
  await child.session.prompt("read-only");
  child.setReadOnly(false);
  await child.session.prompt("promoted");
  const editorNames = new Set<string>(EDIT_SCHEMA_TOOLS);
  const turns = readDeclared(child.logFile).map((turn) =>
    turn.filter((name) => editorNames.has(name)).sort(),
  );
  assert.deepEqual(turns, [[], [...EXTENSION_EDIT_TOOLS].sort()]);
});

for (const mode of ["fresh", "hot", "parked"] as const) {
  nodeTest(
    `explicit +write with deferred exposure survives ${mode} promotion only when not manually disabled`,
    async (t) => {
      const sdk = await loadSDK(packageRoot());
      if (typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
        t.skip("official Pi does not support toolExposure");
        return;
      }
      const settings = { defaultTools: ["+write"], toolExposure: { write: "deferred" } };
      const first = await openChild(t, { readOnly: mode === "fresh", settings });
      if (mode !== "fresh") {
        first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "write"));
        await first.session.prompt("writable with write manually disabled");
        first.setReadOnly(true);
      }
      await first.session.prompt("read-only");
      if (mode !== "fresh") {
        const meta = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
        assert.ok(meta !== undefined && !meta.tools.includes("write"));
        assert.equal(meta.inactive?.includes("write"), true);
        assert.equal(meta.inactiveOverrides?.includes("write"), true);
      }
      let child = first;
      if (mode === "parked") {
        const saved = await park(first);
        assert.ok(saved !== undefined, "expected a native working session");
        child = await openChild(t, { ...first, readOnly: false, saved, settings });
      } else {
        first.setReadOnly(false);
      }
      await child.session.prompt("promoted");
      const turns = readDeclared(first.logFile).map((turn) => turn.includes("write"));
      assert.deepEqual(turns, mode === "fresh" ? [false, true] : [false, false, false]);
    },
  );
}

for (const mode of ["hot", "parked", "empty marker"] as const) {
  nodeTest(`changed deferred editor opt-ins are restored on ${mode} promotion`, async (t) => {
    const sdk = await loadSDK(packageRoot());
    if (typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }
    const tools = mode === "empty marker" ? NATIVE_EDIT_TOOLS : ["write", "replace_text"];
    const toolExposure = Object.fromEntries(
      (mode === "empty marker" ? EDIT_SCHEMA_TOOLS : tools).map(
        (name) => [name, "deferred"] as const,
      ),
    );
    const first = await openChild(t, {
      readOnly: true,
      settings: { defaultTools: tools.map((name) => `-${name}`), toolExposure },
    });
    const marker = path.join(first.root, SUPPRESSED_FILE);
    await first.session.prompt("read-only with excluded tools");
    const initial = read(marker, suppressedSchema);
    if (mode === "empty marker") {
      assert.deepEqual(initial, { tools: [] });
    } else {
      assert.ok(
        initial !== undefined &&
          !tools.some((name) => initial.inactiveOverrides?.includes(name) === true),
      );
    }

    const settings = { defaultTools: tools.map((name) => `+${name}`), toolExposure };
    let child;
    if (mode === "empty marker") {
      child = await reopenWithSettings(t, first, false, settings);
    } else {
      const second = await reopenWithSettings(t, first, true, settings);
      await second.session.prompt("reopened read-only with opted-in tools");
      const reopened = read(marker, suppressedSchema);
      assert.ok(
        reopened !== undefined &&
          !tools.some((name) => reopened.inactiveOverrides?.includes(name) === true),
      );
      if (mode === "parked") {
        child = await reopenWithSettings(t, second, false, settings);
      } else {
        second.setReadOnly(false);
        child = second;
      }
    }
    await child.session.prompt("promoted");
    const turns = readDeclared(first.logFile);
    for (const name of tools) {
      assert.deepEqual(
        turns.map((turn) => turn.includes(name)),
        mode === "empty marker" ? [false, true] : [false, false, true],
        name,
      );
    }
    assert.equal(fs.existsSync(marker), false);
  });
}
