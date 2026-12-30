import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { childRuntime, prepareChildServices } from "../../src/agent/child-runtime.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { loadSDK, packageRoot, runtimeEntry, type WorkingState } from "../../src/agent/host.ts";
import { read } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  EDIT_SCHEMA_TOOLS,
  EXTENSION_EDIT_TOOLS,
  NATIVE_EDIT_TOOLS,
  SUPPRESSED_FILE,
  isParkable,
  openChild,
  readDeclared,
  suppressedSchema,
  writeEditorFixtureExtension,
} from "../support/child-runtime-read-only.ts";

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

nodeTest(
  "global empty defaultTools with project modifier-only override and explicit +write deferred survive promotion on Fitch Pi",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure or layered empty defaultTools");
      return;
    }

    // Item 2: global defaultTools: [] + project defaultTools: ["+tool_search"] must not reactivate editors.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-layered-empty-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const projectPi = path.join(cwd, ".pi");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(projectPi, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultTools: [] }));
    fs.writeFileSync(
      path.join(projectPi, "settings.json"),
      JSON.stringify({ defaultTools: ["+tool_search"] }),
    );
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFile = path.join(root, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile);
    const sessionFile = path.join(root, "child.jsonl");
    const header = sdk.SessionManager.create(cwd, root).getHeader();
    assert.ok(header !== null);
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    const reopened = sdk.SessionManager.open(sessionFile);
    const baseLaunch: Launch = {
      ...usageLaunch(sessionFile),
      cwd,
      agentDir,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let active: Launch = { ...baseLaunch, readOnly: true };
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(sdk, baseLaunch, {
        directory: root,
        token: "layered-empty",
        activeLaunch: () => active,
        saved: undefined,
        started: () => undefined,
        tool: () => undefined,
      }),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    await runtime.session.bindExtensions({ mode: "print" });
    await runtime.session.prompt("turn 1 read-only");
    active = baseLaunch;
    await runtime.session.prompt("turn 2 promoted writable");
    const [t0, t1] = readDeclared(logFile);
    assert.ok(t0 !== undefined && t1 !== undefined);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(t0.includes(tool), false);
    }
    for (const tool of NATIVE_EDIT_TOOLS) {
      assert.equal(
        t1.includes(tool),
        false,
        `global [] + project [+tool_search] must keep built-in ${tool} off on promotion`,
      );
    }
    for (const tool of EXTENSION_EDIT_TOOLS) {
      assert.equal(
        t1.includes(tool),
        true,
        `global [] + project [+tool_search] must preserve extension ${tool} on promotion`,
      );
    }

    // Item 3: explicit +write with toolExposure.write: "deferred" survives fresh read-only -> promote.
    const explicit = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    await explicit.session.prompt("turn 1 read-only with +write deferred");
    explicit.setReadOnly(false);
    await explicit.session.prompt("turn 2 promoted with +write deferred");
    const [e0, e1] = readDeclared(explicit.logFile);
    assert.ok(e0 !== undefined && e1 !== undefined);
    assert.equal(e0.includes("write"), false);
    assert.equal(
      e1.includes("write"),
      true,
      "explicit defaultTools +write with deferred exposure must be restored on promotion",
    );

    // Explicitly deactivated +write with deferred exposure stays off across hot demote -> promote.
    const deactivated = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    deactivated.pi.setActiveTools(
      deactivated.pi.getActiveTools().filter((name) => name !== "write"),
    );
    await deactivated.session.prompt("turn 1 writable with +write deferred deactivated");
    deactivated.setReadOnly(true);
    await deactivated.session.prompt("turn 2 hot demoted read-only");
    const deactivatedMeta = read(path.join(deactivated.root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(deactivatedMeta !== undefined);
    assert.equal(deactivatedMeta.tools.includes("write"), false);
    assert.equal(deactivatedMeta.inactive?.includes("write"), true);
    assert.equal(deactivatedMeta.inactiveOverrides?.includes("write"), true);
    deactivated.setReadOnly(false);
    await deactivated.session.prompt("turn 3 hot promoted writable");
    const [d0, d1, d2] = readDeclared(deactivated.logFile);
    assert.ok(d0 !== undefined && d1 !== undefined && d2 !== undefined);
    assert.equal(d0.includes("write"), false);
    assert.equal(d1.includes("write"), false);
    assert.equal(
      d2.includes("write"),
      false,
      "explicitly deactivated +write deferred must stay off after hot promotion",
    );

    // Cold reopen after parking while read-only with unchanged +write deferred settings must keep write off.
    const coldFirst = await openChild(t, {
      readOnly: false,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    coldFirst.pi.setActiveTools(coldFirst.pi.getActiveTools().filter((name) => name !== "write"));
    await coldFirst.session.prompt("turn 1 writable with +write deferred deactivated");
    coldFirst.setReadOnly(true);
    await coldFirst.session.prompt("turn 2 hot demoted read-only");
    const coldSession = coldFirst.session;
    assert.ok(isParkable(coldSession));
    const hold = await coldSession.acquireWorkingSession({
      boundary: "settled",
      entries: "journal",
    });
    const parkedCold = hold.state;
    await hold.release();
    const reopenedCold = await openChild(t, {
      readOnly: false,
      saved: parkedCold,
      root: coldFirst.root,
      sessionFile: coldFirst.sessionFile,
      settings: {
        defaultTools: ["+write"],
        toolExposure: { write: "deferred" },
      },
    });
    await reopenedCold.session.prompt("turn 3 cold reopened writable");
    const [c0, c1, c2] = readDeclared(coldFirst.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("write"), false);
    assert.equal(c1.includes("write"), false);
    assert.equal(
      c2.includes("write"),
      false,
      "cold reopen with unchanged +write deferred settings must keep deactivated write off",
    );
  },
);

nodeTest(
  "reopening read-only with deferred -write/-replace_text changed to +name restores both on hot promote and cold reopen",
  async (t) => {
    const probe = await loadSDK(packageRoot());
    if (typeof Reflect.get(probe.SettingsManager.prototype, "getToolExposure") !== "function") {
      t.skip("official Pi does not support toolExposure");
      return;
    }

    const startAndReopenReadOnly = async () => {
      const exposure = { write: "deferred", replace_text: "deferred" } as const;
      const first = await openChild(t, {
        readOnly: true,
        settings: {
          defaultTools: ["-write", "-replace_text"],
          toolExposure: exposure,
        },
      });
      await first.session.prompt("turn 1 read-only with deferred -write and -replace_text");
      const meta1 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta1 !== undefined);
      assert.equal(meta1.inactiveOverrides?.includes("write") ?? false, false);
      assert.equal(meta1.inactiveOverrides?.includes("replace_text") ?? false, false);

      const firstSession = first.session;
      const saved1 = isParkable(firstSession)
        ? await (async () => {
            const hold = await firstSession.acquireWorkingSession({
              boundary: "settled",
              entries: "journal",
            });
            try {
              return hold.state;
            } finally {
              await hold.release();
            }
          })()
        : undefined;

      const reopen = async (
        readOnly: boolean,
        saved: WorkingState | undefined,
        token: string,
        readOnlyRef?: { current: boolean },
      ) => {
        const cwd = path.join(first.root, "cwd");
        const agentDir = path.join(first.root, "agent");
        const nextSettings = {
          defaultTools: ["+write", "+replace_text"],
          toolExposure: exposure,
        };
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(nextSettings));
        const reopened =
          saved !== undefined && first.sdk.openWorkingSession !== undefined
            ? first.sdk.openWorkingSession(saved)
            : first.sdk.SessionManager.open(first.sessionFile);
        const launch: Launch = {
          ...usageLaunch(first.sessionFile),
          cwd,
          agentDir,
          sdk: packageRoot(),
          entry: runtimeEntry(),
          sessionId: reopened.getSessionId(),
          context: "fresh",
          provider: "ro-schema-fixture",
          model: "test-model",
          thinking: "off",
          trusted: true,
          ...(readOnly ? { readOnly: true } : {}),
        };
        const prepared = await prepareChildServices(first.sdk, launch, saved);
        const runtime = await first.sdk.createAgentSessionRuntime(
          childRuntime(
            first.sdk,
            launch,
            {
              directory: first.root,
              token,
              activeLaunch: () => {
                const { readOnly: _previous, ...rest } = launch;
                const isReadOnly = readOnlyRef?.current ?? readOnly;
                return isReadOnly ? { ...rest, readOnly: true } : rest;
              },
              saved,
              started: () => undefined,
              tool: () => undefined,
            },
            prepared,
          ),
          { cwd, agentDir, sessionManager: reopened },
        );
        t.after(() => runtime.dispose());
        if (saved !== undefined) {
          prepared.services.settingsManager.applyOverrides(nextSettings);
        }
        await runtime.session.bindExtensions({ mode: "print" });
        return runtime.session;
      };

      const readOnlyFlag = { current: true };
      const secondSession = await reopen(true, saved1, "inv2-ro", readOnlyFlag);
      await secondSession.prompt("turn 2 reopened read-only with +write and +replace_text");
      const meta2 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta2 !== undefined);
      assert.equal(meta2.inactiveOverrides?.includes("write") ?? false, false);
      assert.equal(meta2.inactiveOverrides?.includes("replace_text") ?? false, false);
      return { first, secondSession, readOnlyFlag, reopen };
    };

    const hot = await startAndReopenReadOnly();
    hot.readOnlyFlag.current = false;
    await hot.secondSession.prompt("turn 3 hot promoted");
    const [h0, h1, h2] = readDeclared(hot.first.logFile);
    assert.ok(h0 !== undefined && h1 !== undefined && h2 !== undefined);
    for (const tool of ["write", "replace_text"] as const) {
      assert.equal(h0.includes(tool), false);
      assert.equal(h1.includes(tool), false);
      assert.equal(
        h2.includes(tool),
        true,
        `hot promotion after read-only reopen with +${tool} deferred must restore ${tool}`,
      );
    }

    const cold = await startAndReopenReadOnly();
    const coldSecond = cold.secondSession;
    const saved2 = isParkable(coldSecond)
      ? await (async () => {
          const hold = await coldSecond.acquireWorkingSession({
            boundary: "settled",
            entries: "journal",
          });
          try {
            return hold.state;
          } finally {
            await hold.release();
          }
        })()
      : undefined;
    const thirdSession = await cold.reopen(false, saved2, "inv2-rw");
    await thirdSession.prompt("turn 3 cold reopened writable");
    const [c0, c1, c2] = readDeclared(cold.first.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    for (const tool of ["write", "replace_text"] as const) {
      assert.equal(c0.includes(tool), false);
      assert.equal(c1.includes(tool), false);
      assert.equal(
        c2.includes(tool),
        true,
        `cold reopen after read-only reopen with +${tool} deferred must restore ${tool}`,
      );
    }

    // All editors deferred with -edit/-write writes an empty { tools: [] } marker; cold writable reopen with +edit/+write must still run overrides.
    const allDeferred = Object.fromEntries(
      EDIT_SCHEMA_TOOLS.map((name) => [name, "deferred"] as const),
    );
    const emptyMarker = await openChild(t, {
      readOnly: true,
      settings: {
        defaultTools: ["-edit", "-write"],
        toolExposure: allDeferred,
      },
    });
    await emptyMarker.session.prompt("turn 1 read-only with all editors deferred and -edit/-write");
    assert.deepEqual(read(path.join(emptyMarker.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: [],
    });
    const emptyMarkerSession = emptyMarker.session;
    assert.ok(isParkable(emptyMarkerSession));
    const emptyHold = await emptyMarkerSession.acquireWorkingSession({
      boundary: "settled",
      entries: "journal",
    });
    const emptySaved = emptyHold.state;
    await emptyHold.release();
    const emptyCwd = path.join(emptyMarker.root, "cwd");
    const emptyAgentDir = path.join(emptyMarker.root, "agent");
    const emptyNextSettings = {
      defaultTools: ["+edit", "+write"],
      toolExposure: allDeferred,
    };
    fs.writeFileSync(path.join(emptyAgentDir, "settings.json"), JSON.stringify(emptyNextSettings));
    const emptyReopened =
      emptyMarker.sdk.openWorkingSession !== undefined
        ? emptyMarker.sdk.openWorkingSession(emptySaved)
        : emptyMarker.sdk.SessionManager.open(emptyMarker.sessionFile);
    const emptyLaunch: Launch = {
      ...usageLaunch(emptyMarker.sessionFile),
      cwd: emptyCwd,
      agentDir: emptyAgentDir,
      sdk: packageRoot(),
      entry: runtimeEntry(),
      sessionId: emptyReopened.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const emptyPrepared = await prepareChildServices(emptyMarker.sdk, emptyLaunch, emptySaved);
    const emptyRuntime = await emptyMarker.sdk.createAgentSessionRuntime(
      childRuntime(
        emptyMarker.sdk,
        emptyLaunch,
        {
          directory: emptyMarker.root,
          token: "empty-marker-rw",
          activeLaunch: () => emptyLaunch,
          saved: emptySaved,
          started: () => undefined,
          tool: () => undefined,
        },
        emptyPrepared,
      ),
      { cwd: emptyCwd, agentDir: emptyAgentDir, sessionManager: emptyReopened },
    );
    t.after(() => emptyRuntime.dispose());
    emptyPrepared.services.settingsManager.applyOverrides(emptyNextSettings);
    await emptyRuntime.session.bindExtensions({ mode: "print" });
    await emptyRuntime.session.prompt("turn 2 cold reopened writable with +edit/+write");
    assert.equal(fs.existsSync(path.join(emptyMarker.root, SUPPRESSED_FILE)), false);
    const [e0, e1] = readDeclared(emptyMarker.logFile);
    assert.ok(e0 !== undefined && e1 !== undefined);
    for (const tool of NATIVE_EDIT_TOOLS) {
      assert.equal(e0.includes(tool), false);
      assert.equal(
        e1.includes(tool),
        true,
        `cold writable reopen from empty { tools: [] } marker with +${tool} deferred must activate ${tool}`,
      );
    }
  },
);
