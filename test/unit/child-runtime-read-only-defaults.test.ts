import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

nodeTest(
  "fresh readOnly child respects configured defaultTools (-apply_patch and +write_files) across promotion",
  async (t) => {
    const child = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["-apply_patch", "+write_files"] },
    });
    await child.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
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
    assert.equal(turn1.includes("apply_patch"), false, "-apply_patch must stay inactive");
    assert.equal(turn1.includes("write_files"), true, "+write_files must be restored");
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
  },
);

nodeTest(
  "promotion does not restore a persisted suppressed tool that defaultTools now disables",
  async (t) => {
    const first = await openChild(t, { readOnly: true });
    await first.session.prompt("turn 1 read-only before settings update");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });

    const promoted = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
      settings: { defaultTools: ["-apply_patch"] },
    });
    await promoted.session.prompt("turn 2 promoted after -apply_patch configured");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);

    const turns = readDeclared(first.logFile);
    assert.equal(turns.length, 2);
    const [, turn1] = turns;
    assert.ok(turn1 !== undefined);
    assert.equal(
      turn1.includes("apply_patch"),
      false,
      "-apply_patch must override persisted tools",
    );
    assert.equal(turn1.includes("edit"), true);
    assert.equal(turn1.includes("write"), true);
    assert.equal(turn1.includes("replace_text"), true);
    assert.equal(turn1.includes("write_files"), true);
  },
);

nodeTest(
  "hot promotion filters result.toActivate against -apply_patch and reopen respects +apply_patch over persisted inactive",
  async (t) => {
    // Case A: apply_patch was active when suppressed, then defaultTools changes to ["-apply_patch"]
    // before hot promotion; apply_patch must not be activated.
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-tools-"));
    t.after(() => fs.rmSync(rootA, { recursive: true, force: true }));
    const cwdA = path.join(rootA, "cwd");
    const agentDirA = path.join(rootA, "agent");
    const extDirA = path.join(agentDirA, "extensions");
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(extDirA, { recursive: true });
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFileA = path.join(rootA, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirA, "editor-fixture.js"), sdkRoot, logFileA);
    const sessionFileA = path.join(rootA, "child.jsonl");
    const headerA = sdk.SessionManager.create(cwdA, rootA).getHeader();
    assert.ok(headerA !== null);
    fs.writeFileSync(sessionFileA, `${JSON.stringify(headerA)}\n`, "utf8");
    const reopenedA = sdk.SessionManager.open(sessionFileA);
    const baseLaunchA: Launch = {
      ...usageLaunch(sessionFileA),
      cwd: cwdA,
      agentDir: agentDirA,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedA.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeA: Launch = { ...baseLaunchA, readOnly: true };
    const preparedA = await prepareChildServices(sdk, baseLaunchA, undefined);
    const runtimeA = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchA,
        {
          directory: rootA,
          token: "case-a",
          activeLaunch: () => activeA,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedA,
      ),
      { cwd: cwdA, agentDir: agentDirA, sessionManager: reopenedA },
    );
    t.after(() => runtimeA.dispose());
    await runtimeA.session.bindExtensions({ mode: "print" });
    await runtimeA.session.prompt("turn 1 read-only");
    assert.deepEqual(read(path.join(rootA, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["apply_patch", "edit", "replace_text", "write", "write_files"],
    });
    // Explicitly remove apply_patch via defaultTools before hot promotion.
    preparedA.services.settingsManager.applyOverrides({ defaultTools: ["-apply_patch"] });
    activeA = baseLaunchA;
    await runtimeA.session.prompt("turn 2 hot promoted after -apply_patch");
    const turnsA = readDeclared(logFileA);
    assert.equal(turnsA.length, 2);
    const [turnA0, turnA1] = turnsA;
    assert.ok(turnA0 !== undefined && turnA1 !== undefined);
    assert.equal(turnA0.includes("apply_patch"), false);
    assert.equal(
      turnA1.includes("apply_patch"),
      false,
      "hot promotion must not activate apply_patch when defaultTools now contains -apply_patch",
    );
    assert.equal(turnA1.includes("edit"), true);
    assert.equal(turnA1.includes("write"), true);
    assert.equal(turnA1.includes("replace_text"), true);
    assert.equal(turnA1.includes("write_files"), true);

    // Case B: apply_patch was inactive when parked (persisted inactive entry), then on writable
    // reopen settings.defaultTools explicitly opts it in via ["+apply_patch"]; ensure
    // finishReadOnlyRestore does not add apply_patch to toDeactivate and remove it.
    const first = await openChild(t, { readOnly: false });
    first.pi.setActiveTools(first.pi.getActiveTools().filter((name) => name !== "apply_patch"));
    first.setReadOnly(true);
    await first.session.prompt("turn 1 demoted with apply_patch inactive");
    assert.deepEqual(read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema), {
      tools: ["edit", "replace_text", "write", "write_files"],
      inactive: ["apply_patch"],
    });
    let saved: WorkingState | undefined;
    if (isParkable(first.session)) {
      const hold = await first.session.acquireWorkingSession({
        boundary: "settled",
        entries: "journal",
      });
      try {
        saved = hold.state;
      } finally {
        await hold.release();
      }
    }
    const cwdB = path.join(first.root, "cwd");
    const agentDirB = path.join(first.root, "agent");
    fs.writeFileSync(
      path.join(agentDirB, "settings.json"),
      JSON.stringify({ defaultTools: ["+apply_patch"] }),
    );
    const reopenedB =
      saved !== undefined && sdk.openWorkingSession !== undefined
        ? sdk.openWorkingSession(saved)
        : sdk.SessionManager.open(first.sessionFile);
    const launchB: Launch = {
      ...usageLaunch(first.sessionFile),
      cwd: cwdB,
      agentDir: agentDirB,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedB.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    const preparedB = await prepareChildServices(sdk, launchB, saved);
    const runtimeB = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        launchB,
        {
          directory: first.root,
          token: "case-b",
          activeLaunch: () => launchB,
          saved,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedB,
      ),
      { cwd: cwdB, agentDir: agentDirB, sessionManager: reopenedB },
    );
    t.after(() => runtimeB.dispose());
    // Apply after createAgentSessionRuntime because Fitch Pi workingSession restores saved.settings during session creation.
    if (saved !== undefined) {
      preparedB.services.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
    }
    // Do not pre-activate apply_patch manually: reopen with +apply_patch must activate it directly
    // even when apply_patch was persisted in inactive and absent from the restored active set.
    await runtimeB.session.bindExtensions({ mode: "print" });
    await runtimeB.session.prompt("turn 2 reopened writable with +apply_patch");
    assert.equal(fs.existsSync(path.join(first.root, SUPPRESSED_FILE)), false);
    const turnsB = readDeclared(first.logFile);
    assert.equal(turnsB.length, 2);
    const [turnB0, turnB1] = turnsB;
    assert.ok(turnB0 !== undefined && turnB1 !== undefined);
    assert.equal(turnB0.includes("apply_patch"), false);
    assert.equal(
      turnB1.includes("apply_patch"),
      true,
      "reopen with +apply_patch must activate apply_patch even when persisted inactive",
    );
  },
);

nodeTest(
  "manually disabled default-active apply_patch honors later +apply_patch consistently on hot promotion and restart",
  async (t) => {
    const demoteWithApplyPatchDisabled = async (
      label: string,
    ): Promise<Awaited<ReturnType<typeof openChild>>> => {
      const child = await openChild(t, { readOnly: false });
      child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "apply_patch"));
      await child.session.prompt(`${label} turn 1 writable with apply_patch manually disabled`);
      child.setReadOnly(true);
      await child.session.prompt(`${label} turn 2 demoted read-only`);
      assert.deepEqual(read(path.join(child.root, SUPPRESSED_FILE), suppressedSchema), {
        tools: ["edit", "replace_text", "write", "write_files"],
        inactive: ["apply_patch"],
      });
      return child;
    };

    const hot = await demoteWithApplyPatchDisabled("hot");
    hot.session.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
    hot.setReadOnly(false);
    await hot.session.prompt("hot turn 3 promoted writable with +apply_patch");
    const [hot0, hot1, hot2] = readDeclared(hot.logFile);
    assert.ok(hot0 !== undefined && hot1 !== undefined && hot2 !== undefined);
    assert.equal(hot0.includes("apply_patch"), false);
    assert.equal(hot1.includes("apply_patch"), false);
    assert.equal(
      hot2.includes("apply_patch"),
      true,
      "hot promotion with +apply_patch must activate manually disabled apply_patch",
    );

    const first = await demoteWithApplyPatchDisabled("cold");
    const cold = await openChild(t, {
      readOnly: false,
      root: first.root,
      sessionFile: first.sessionFile,
      settings: { defaultTools: ["+apply_patch"] },
    });
    await cold.session.prompt("cold turn 3 reopened writable with +apply_patch");
    const coldFinal = readDeclared(first.logFile).at(-1);
    assert.ok(coldFinal !== undefined);
    assert.equal(
      coldFinal.includes("apply_patch"),
      true,
      "cold reopen with +apply_patch must activate manually disabled apply_patch",
    );
  },
);

nodeTest(
  "empty and malformed defaultTools keep built-in editors off while preserving extension editors",
  async (t) => {
    const cases: readonly unknown[] = [[], "read,bash", [null]];
    for (const value of cases) {
      const child = await openChild(t, {
        readOnly: true,
        settings: { defaultTools: value },
      });
      await child.session.prompt(`turn 1 read-only with defaultTools ${JSON.stringify(value)}`);
      child.setReadOnly(false);
      await child.session.prompt(`turn 2 promoted with defaultTools ${JSON.stringify(value)}`);
      const [t0, t1] = readDeclared(child.logFile);
      assert.ok(t0 !== undefined && t1 !== undefined);
      for (const tool of EDIT_SCHEMA_TOOLS) {
        assert.equal(t0.includes(tool), false, `read-only must omit ${tool}`);
      }
      for (const tool of NATIVE_EDIT_TOOLS) {
        assert.equal(
          t1.includes(tool),
          false,
          `defaultTools ${JSON.stringify(value)} must keep built-in ${tool} off on promotion`,
        );
      }
      for (const tool of EXTENSION_EDIT_TOOLS) {
        assert.equal(
          t1.includes(tool),
          true,
          `defaultTools ${JSON.stringify(value)} must preserve extension ${tool} on promotion`,
        );
      }
    }
  },
);

nodeTest(
  "hot promotion keeps deactivated native edit off unless +edit overrides it, and honors -edit/-write settings overrides",
  async (t) => {
    // Case A: intentionally deactivated native edit stays deactivated after unshadowing on hot promotion.
    const child = await openChild(t, { readOnly: false });
    child.pi.setActiveTools(child.pi.getActiveTools().filter((name) => name !== "edit"));
    await child.session.prompt("turn 1 writable with edit disabled");
    child.setReadOnly(true);
    await child.session.prompt("turn 2 hot demoted read-only");
    child.setReadOnly(false);
    await child.session.prompt("turn 3 hot promoted writable");
    const [turn0, turn1, turn2] = readDeclared(child.logFile);
    assert.ok(turn0 !== undefined && turn1 !== undefined && turn2 !== undefined);
    assert.equal(turn0.includes("edit"), false);
    assert.equal(turn0.includes("write"), true);
    assert.equal(turn1.includes("edit"), false);
    assert.equal(turn1.includes("write"), false);
    assert.equal(
      turn2.includes("edit"),
      false,
      "intentionally deactivated edit must stay off after hot promotion",
    );
    assert.equal(turn2.includes("write"), true);

    // Case B: changing defaultTools to ["-edit", "-write"] before hot promotion suppresses both on unshadow.
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-neg-native-"));
    t.after(() => fs.rmSync(rootB, { recursive: true, force: true }));
    const cwdB = path.join(rootB, "cwd");
    const agentDirB = path.join(rootB, "agent");
    const extDirB = path.join(agentDirB, "extensions");
    fs.mkdirSync(cwdB, { recursive: true });
    fs.mkdirSync(extDirB, { recursive: true });
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFileB = path.join(rootB, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirB, "editor-fixture.js"), sdkRoot, logFileB);
    const sessionFileB = path.join(rootB, "child.jsonl");
    const headerB = sdk.SessionManager.create(cwdB, rootB).getHeader();
    assert.ok(headerB !== null);
    fs.writeFileSync(sessionFileB, `${JSON.stringify(headerB)}\n`, "utf8");
    const reopenedB = sdk.SessionManager.open(sessionFileB);
    const baseLaunchB: Launch = {
      ...usageLaunch(sessionFileB),
      cwd: cwdB,
      agentDir: agentDirB,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedB.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeB: Launch = { ...baseLaunchB, readOnly: true };
    const preparedB = await prepareChildServices(sdk, baseLaunchB, undefined);
    const runtimeB = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchB,
        {
          directory: rootB,
          token: "neg-native",
          activeLaunch: () => activeB,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        preparedB,
      ),
      { cwd: cwdB, agentDir: agentDirB, sessionManager: reopenedB },
    );
    t.after(() => runtimeB.dispose());
    await runtimeB.session.bindExtensions({ mode: "print" });
    await runtimeB.session.prompt("turn 1 read-only");
    preparedB.services.settingsManager.applyOverrides({ defaultTools: ["-edit", "-write"] });
    activeB = baseLaunchB;
    await runtimeB.session.prompt("turn 2 hot promoted with -edit -write");
    const [b0, b1] = readDeclared(logFileB);
    assert.ok(b0 !== undefined && b1 !== undefined);
    assert.equal(b0.includes("edit"), false);
    assert.equal(b0.includes("write"), false);
    assert.equal(b1.includes("edit"), false, "-edit must stay off after hot promotion");
    assert.equal(b1.includes("write"), false, "-write must stay off after hot promotion");
    assert.equal(b1.includes("replace_text"), true);

    // Case C: explicit +edit added while read-only activates edit disabled before hot demotion.
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-keep-off-"));
    t.after(() => fs.rmSync(rootC, { recursive: true, force: true }));
    const cwdC = path.join(rootC, "cwd");
    const agentDirC = path.join(rootC, "agent");
    const extDirC = path.join(agentDirC, "extensions");
    fs.mkdirSync(cwdC, { recursive: true });
    fs.mkdirSync(extDirC, { recursive: true });
    const logFileC = path.join(rootC, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDirC, "editor-fixture.js"), sdkRoot, logFileC);
    const sessionFileC = path.join(rootC, "child.jsonl");
    const headerC = sdk.SessionManager.create(cwdC, rootC).getHeader();
    assert.ok(headerC !== null);
    fs.writeFileSync(sessionFileC, `${JSON.stringify(headerC)}\n`, "utf8");
    const reopenedC = sdk.SessionManager.open(sessionFileC);
    const baseLaunchC: Launch = {
      ...usageLaunch(sessionFileC),
      cwd: cwdC,
      agentDir: agentDirC,
      sdk: sdkRoot,
      entry: runtimeEntry(),
      sessionId: reopenedC.getSessionId(),
      context: "fresh",
      provider: "ro-schema-fixture",
      model: "test-model",
      thinking: "off",
      trusted: true,
    };
    let activeC: Launch = baseLaunchC;
    let piC: ExtensionAPI | undefined;
    const preparedC = await prepareChildServices(sdk, baseLaunchC, undefined);
    const runtimeC = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunchC,
        {
          directory: rootC,
          token: "keep-off",
          activeLaunch: () => activeC,
          saved: undefined,
          started: (pi) => {
            piC = pi;
          },
          tool: () => undefined,
        },
        preparedC,
      ),
      { cwd: cwdC, agentDir: agentDirC, sessionManager: reopenedC },
    );
    t.after(() => runtimeC.dispose());
    await runtimeC.session.bindExtensions({ mode: "print" });
    assert.ok(piC !== undefined);
    piC.setActiveTools(piC.getActiveTools().filter((name) => name !== "edit"));
    await runtimeC.session.prompt("turn 1 writable with edit disabled");
    activeC = { ...baseLaunchC, readOnly: true };
    await runtimeC.session.prompt("turn 2 hot demoted read-only");
    preparedC.services.settingsManager.applyOverrides({ defaultTools: ["+edit"] });
    activeC = baseLaunchC;
    await runtimeC.session.prompt("turn 3 hot promoted after +edit added");
    const [c0, c1, c2] = readDeclared(logFileC);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("edit"), false);
    assert.equal(c1.includes("edit"), false);
    assert.equal(
      c2.includes("edit"),
      true,
      "hot promotion with +edit must activate manually disabled edit",
    );
    assert.equal(c2.includes("write"), true);

    const coldC = await openChild(t, {
      readOnly: false,
      root: rootC,
      sessionFile: sessionFileC,
      settings: { defaultTools: ["+edit"] },
    });
    await coldC.session.prompt("turn 4 cold reopened writable with +edit");
    const c3 = readDeclared(logFileC).at(-1);
    assert.ok(c3 !== undefined);
    assert.equal(c3.includes("edit"), true, "cold reopen with +edit must activate edit");
    assert.equal(c3.includes("write"), true);
  },
);

nodeTest(
  "explicit non-modifier defaultTools list preserves extension editors and activates named defaultActive: false tools",
  async (t) => {
    const child = await openChild(t, {
      readOnly: true,
      settings: { defaultTools: ["read", "bash", "edit", "write"] },
    });
    await child.session.prompt("turn 1 read-only with explicit defaultTools");
    child.setReadOnly(false);
    await child.session.prompt("turn 2 hot promoted with explicit defaultTools");
    const [t0, t1] = readDeclared(child.logFile);
    assert.ok(t0 !== undefined && t1 !== undefined);
    for (const tool of EDIT_SCHEMA_TOOLS) {
      assert.equal(t0.includes(tool), false, `read-only must omit ${tool}`);
      assert.equal(
        t1.includes(tool),
        true,
        `explicit built-in defaultTools list must restore ${tool} on promotion`,
      );
    }

    // Naming a defaultActive: false extension tool in a non-modifier list must activate it on promotion.
    const named = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["read", "write_files"] },
    });
    await named.session.prompt("turn 1 read-only with named write_files");
    named.setReadOnly(false);
    await named.session.prompt("turn 2 hot promoted with named write_files");
    const [n0, n1] = readDeclared(named.logFile);
    assert.ok(n0 !== undefined && n1 !== undefined);
    assert.equal(n0.includes("write_files"), false);
    assert.equal(
      n1.includes("write_files"),
      true,
      "defaultTools naming write_files must activate defaultActive: false write_files on promotion",
    );
    assert.equal(n1.includes("replace_text"), true);
    assert.equal(n1.includes("apply_patch"), true);
    assert.equal(n1.includes("edit"), false);
    assert.equal(n1.includes("write"), false);

    // Explicit -write_files modifier after listing write_files still wins.
    const excluded = await openChild(t, {
      readOnly: true,
      defaultActiveFalse: ["write_files"],
      settings: { defaultTools: ["read", "write_files", "-write_files"] },
    });
    await excluded.session.prompt("turn 1 read-only with write_files then -write_files");
    excluded.setReadOnly(false);
    await excluded.session.prompt("turn 2 hot promoted with write_files then -write_files");
    const [x0, x1] = readDeclared(excluded.logFile);
    assert.ok(x0 !== undefined && x1 !== undefined);
    assert.equal(x0.includes("write_files"), false);
    assert.equal(x1.includes("write_files"), false);
  },
);

nodeTest(
  "reopening read-only after changing -apply_patch to +apply_patch activates apply_patch on both hot promote and cold reopen",
  async (t) => {
    const startWithMinusAndReopenReadOnly = async () => {
      const first = await openChild(t, {
        readOnly: true,
        settings: { defaultTools: ["-apply_patch"] },
      });
      await first.session.prompt("turn 1 read-only with -apply_patch");
      const meta1 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta1 !== undefined);
      assert.equal(meta1.inactive?.includes("apply_patch"), true);
      assert.equal(meta1.inactiveOverrides?.includes("apply_patch") ?? false, false);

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
        setReadOnlyRef?: { current: boolean },
      ) => {
        const cwd = path.join(first.root, "cwd");
        const agentDir = path.join(first.root, "agent");
        fs.writeFileSync(
          path.join(agentDir, "settings.json"),
          JSON.stringify({ defaultTools: ["+apply_patch"] }),
        );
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
                const isReadOnly = setReadOnlyRef?.current ?? readOnly;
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
        // Apply after createAgentSessionRuntime because Fitch Pi workingSession restores saved.settings during session creation.
        if (saved !== undefined) {
          prepared.services.settingsManager.applyOverrides({ defaultTools: ["+apply_patch"] });
        }
        await runtime.session.bindExtensions({ mode: "print" });
        return runtime.session;
      };

      const readOnlyFlag = { current: true };
      const secondSession = await reopen(true, saved1, "hop-ro", readOnlyFlag);
      await secondSession.prompt("turn 2 reopened read-only with +apply_patch");
      const meta2 = read(path.join(first.root, SUPPRESSED_FILE), suppressedSchema);
      assert.ok(meta2 !== undefined);
      assert.equal(
        meta2.inactiveOverrides?.includes("apply_patch") ?? false,
        false,
        "persisted -apply_patch inactive must not be promoted into inactiveOverrides when settings switch to +apply_patch",
      );
      return { first, secondSession, readOnlyFlag, reopen };
    };

    // Cold reopen path: -apply_patch -> reopen read-only (+apply_patch) -> cold reopen writable (+apply_patch).
    const cold = await startWithMinusAndReopenReadOnly();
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
    const thirdSession = await cold.reopen(false, saved2, "hop-rw");
    await thirdSession.prompt("turn 3 reopened writable with +apply_patch");
    const [c0, c1, c2] = readDeclared(cold.first.logFile);
    assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
    assert.equal(c0.includes("apply_patch"), false);
    assert.equal(c1.includes("apply_patch"), false);
    assert.equal(
      c2.includes("apply_patch"),
      true,
      "cold reopening writable with +apply_patch after a read-only hop must activate apply_patch",
    );

    // Hot promotion path: -apply_patch -> reopen read-only (+apply_patch) -> hot promote same running child.
    const hot = await startWithMinusAndReopenReadOnly();
    hot.readOnlyFlag.current = false;
    await hot.secondSession.prompt("turn 3 hot promoted same child with +apply_patch");
    const [h0, h1, h2] = readDeclared(hot.first.logFile);
    assert.ok(h0 !== undefined && h1 !== undefined && h2 !== undefined);
    assert.equal(h0.includes("apply_patch"), false);
    assert.equal(h1.includes("apply_patch"), false);
    assert.equal(
      h2.includes("apply_patch"),
      true,
      "hot promoting the same reopened read-only child with +apply_patch must activate apply_patch",
    );
  },
);

nodeTest(
  "writable settings-excluded and defaultActive: false editors activate on hot promotion after settings switch to +name",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ro-invariant1-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "cwd");
    const agentDir = path.join(root, "agent");
    const extDir = path.join(agentDir, "extensions");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-edit", "-apply_patch"] }),
    );
    const sdkRoot = packageRoot();
    const sdk = await loadSDK(sdkRoot);
    const logFile = path.join(root, "declared.jsonl");
    writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile, [
      "write_files",
    ]);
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
    const prepared = await prepareChildServices(sdk, baseLaunch, undefined);
    let active: Launch = baseLaunch;
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
        sdk,
        baseLaunch,
        {
          directory: root,
          token: "inv1",
          activeLaunch: () => active,
          saved: undefined,
          started: () => undefined,
          tool: () => undefined,
        },
        prepared,
      ),
      { cwd, agentDir, sessionManager: reopened },
    );
    t.after(() => runtime.dispose());
    await runtime.session.bindExtensions({ mode: "print" });
    if (typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") !== "function") {
      // Official Pi does not apply defaultTools -name modifiers to extension tools during registration.
      runtime.session.setActiveToolsByName(
        runtime.session.getActiveToolNames().filter((name) => name !== "apply_patch"),
      );
    }
    await runtime.session.prompt(
      "turn 1 writable with -edit, -apply_patch, defaultActive:false write_files",
    );
    active = { ...baseLaunch, readOnly: true };
    await runtime.session.prompt("turn 2 hot demoted read-only");
    const meta = read(path.join(root, SUPPRESSED_FILE), suppressedSchema);
    assert.ok(meta !== undefined);
    assert.equal(meta.inactiveOverrides?.includes("edit") ?? false, false);
    assert.equal(meta.inactiveOverrides?.includes("apply_patch") ?? false, false);
    assert.equal(meta.inactiveOverrides?.includes("write_files") ?? false, false);
    prepared.services.settingsManager.applyOverrides({
      defaultTools: ["+edit", "+apply_patch", "+write_files"],
    });
    active = baseLaunch;
    await runtime.session.prompt("turn 3 hot promoted with +edit, +apply_patch, +write_files");
    const [t0, t1, t2] = readDeclared(logFile);
    assert.ok(t0 !== undefined && t1 !== undefined && t2 !== undefined);
    for (const tool of ["edit", "apply_patch", "write_files"] as const) {
      assert.equal(t0.includes(tool), false, `writable initial turn must omit ${tool}`);
      assert.equal(t1.includes(tool), false, `read-only turn must omit ${tool}`);
      assert.equal(
        t2.includes(tool),
        true,
        `hot promotion after switching to +${tool} must activate ${tool}`,
      );
    }
  },
);
